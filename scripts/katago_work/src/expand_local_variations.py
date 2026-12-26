#!/usr/bin/env python3
"""
Fun with Go Academy — Task 02: Local / Corner Variation Tree Expander
=====================================================================

Uses KataGo's Analysis Engine with `allowMoves` locked to each puzzle's local
corner/fighting bounding box to expand branching right variations, strong
opponent resistances, and tempting wrong refutations into `puzzle.moves[]`.

Safeguards built in:
- Atomic writes (.tmp -> os.replace) so interrupted Colab runs never corrupt JSON.
- Preserves existing teacher-authored branches (`source: "teacher"`) intact.
- Normalizes winrates cleanly regardless of analysis.cfg's reportAnalysisWinratesAs.
- Respects node cap (default 120, strictly under Academy's 400-node & Firestore limits).
- Can be invoked directly via CLI OR driven in batch by task_orchestrator.py.
"""

from __future__ import annotations

import argparse
from collections import deque
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

GTP_COLS = "ABCDEFGHJKLMNOPQRST"


def xy_to_gtp(x: int, y: int, board_size: int) -> str:
    return f"{GTP_COLS[x]}{board_size - y}"


def gtp_to_xy(gtp: str, board_size: int) -> tuple[int, int] | None:
    s = gtp.strip().upper()
    if s == "PASS" or not s:
        return None
    col = GTP_COLS.find(s[0])
    if col < 0:
        return None
    try:
        row = int(s[1:])
    except ValueError:
        return None
    y = board_size - row
    if not (0 <= col < board_size and 0 <= y < board_size):
        return None
    return (col, y)


def opposite(color: str) -> str:
    return "W" if color == "B" else "B"


def read_winrate_mode(cfg_path: Path) -> str:
    mode = "BLACK"
    for line in cfg_path.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = line.split("#", 1)[0].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        if key.strip().lower() == "reportanalysiswinratesas":
            candidate = val.strip().upper()
            if candidate in {"BLACK", "WHITE", "SIDETOMOVE"}:
                mode = candidate
    return mode


def compute_local_allow_moves(puzzle: dict[str, Any], padding: int) -> list[str]:
    """
    Compute the local GTP search box (`allowMoves`) for KataGo:
      1. If teacher explicitly drew a `focusBox` ({minX, maxX, minY, maxY}), honor it strictly.
      2. Otherwise, focus strictly on `rightMoves` + existing `moves[]` so a distant tenuki
         blunder in `wrongMoves` never drags the search box across the board.
      3. Fallback to `wrongMoves` or `stones` only when neither `rightMoves` nor `moves[]` exist
         (e.g., fresh 4-stone joseki starting positions).
    """
    board_size = int(puzzle["boardSize"])

    # Priority 1: Explicit teacher-selected focusBox
    fb = puzzle.get("focusBox")
    if isinstance(fb, dict) and all(k in fb for k in ("minX", "maxX", "minY", "maxY")):
        min_x = max(0, min(board_size - 1, int(fb["minX"])))
        max_x = max(0, min(board_size - 1, int(fb["maxX"])))
        min_y = max(0, min(board_size - 1, int(fb["minY"])))
        max_y = max(0, min(board_size - 1, int(fb["maxY"])))
        if min_x <= max_x and min_y <= max_y:
            return [
                xy_to_gtp(x, y, board_size)
                for y in range(min_y, max_y + 1)
                for x in range(min_x, max_x + 1)
            ]

    # Priority 2: Focal points from rightMoves + existing variation tree moves[]
    focal: list[tuple[int, int]] = []
    for ans in puzzle.get("rightMoves") or []:
        if "x" in ans and "y" in ans:
            focal.append((int(ans["x"]), int(ans["y"])))

    def collect_tree(nodes: list[dict[str, Any]]) -> None:
        for n in nodes:
            if not n.get("pass") and "x" in n and "y" in n:
                focal.append((int(n["x"]), int(n["y"])))
            collect_tree(n.get("children") or [])

    collect_tree(puzzle.get("moves") or [])

    # Priority 3: Fallback only if no rightMoves or moves[] exist yet
    if not focal:
        for ans in puzzle.get("wrongMoves") or []:
            if "x" in ans and "y" in ans:
                focal.append((int(ans["x"]), int(ans["y"])))

    if not focal:
        for st in puzzle.get("stones") or []:
            focal.append((int(st["x"]), int(st["y"])))

    if not focal:
        return [
            xy_to_gtp(x, y, board_size)
            for y in range(board_size)
            for x in range(board_size)
        ]

    min_x = max(0, min(x for x, _ in focal) - padding)
    max_x = min(board_size - 1, max(x for x, _ in focal) + padding)
    min_y = max(0, min(y for _, y in focal) - padding)
    max_y = min(board_size - 1, max(y for _, y in focal) + padding)

    stone_xs = [
        int(s["x"])
        for s in (puzzle.get("stones") or [])
        if min_x - 2 <= int(s["x"]) <= max_x + 2
        and min_y - 2 <= int(s["y"]) <= max_y + 2
    ]
    stone_ys = [
        int(s["y"])
        for s in (puzzle.get("stones") or [])
        if min_x - 2 <= int(s["x"]) <= max_x + 2
        and min_y - 2 <= int(s["y"]) <= max_y + 2
    ]
    if stone_xs and stone_ys:
        min_x = max(0, min(min_x, min(stone_xs) - 1))
        max_x = min(board_size - 1, max(max_x, max(stone_xs) + 1))
        min_y = max(0, min(min_y, min(stone_ys) - 1))
        max_y = min(board_size - 1, max(max_y, max(stone_ys) + 1))

    if min_x <= 2:
        min_x = 0
    if max_x >= board_size - 3:
        max_x = board_size - 1
    if min_y <= 2:
        min_y = 0
    if max_y >= board_size - 3:
        max_y = board_size - 1

    return [
        xy_to_gtp(x, y, board_size)
        for y in range(min_y, max_y + 1)
        for x in range(min_x, max_x + 1)
    ]


class LocalVariationKataGoClient:
    """Persistent KataGo analysis subprocess shared across all puzzles in Task 02."""

    def __init__(self, katago_bin: Path, model_path: Path, config_path: Path) -> None:
        self.katago_bin = katago_bin
        self.model_path = model_path
        self.config_path = config_path
        self.wr_mode = read_winrate_mode(config_path)
        self.proc: subprocess.Popen | None = None
        self.stderr_lines: deque[str] = deque(maxlen=100)
        self._qid = 0

    def start(self) -> None:
        self.proc = subprocess.Popen(
            [
                str(self.katago_bin),
                "analysis",
                "-model",
                str(self.model_path),
                "-config",
                str(self.config_path),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )

        def _drain() -> None:
            assert self.proc and self.proc.stderr
            for line in self.proc.stderr:
                self.stderr_lines.append(line.rstrip())

        threading.Thread(target=_drain, daemon=True).start()

    def ensure_alive(self) -> None:
        if self.proc is None or self.proc.poll() is not None:
            self.close()
            self.start()

    def __enter__(self) -> "LocalVariationKataGoClient":
        self.start()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def query(
        self,
        board_size: int,
        initial_stones: list[list[str]],
        moves: list[list[str]],
        to_play: str,
        allow_moves: list[str],
        visits: int,
    ) -> dict[str, Any]:
        self.ensure_alive()
        assert self.proc and self.proc.stdin and self.proc.stdout
        self._qid += 1
        qid = f"lv-{self._qid}"
        req: dict[str, Any] = {
            "id": qid,
            "rules": "chinese",
            "komi": 7.5,
            "boardXSize": board_size,
            "boardYSize": board_size,
            "initialStones": initial_stones,
            "moves": moves,
            "initialPlayer": to_play,
            "maxVisits": visits,
            "includePolicy": False,
            "overrideSettings": {
                "reportAnalysisWinratesAs": "BLACK",
            },
        }
        if allow_moves:
            req["allowMoves"] = [
                {"player": to_play, "moves": allow_moves, "untilDepth": 1}
            ]

        self.proc.stdin.write(json.dumps(req) + "\n")
        self.proc.stdin.flush()

        while True:
            line = self.proc.stdout.readline()
            if not line:
                tail = "\n".join(list(self.stderr_lines)[-20:])
                raise RuntimeError(f"KataGo exited unexpectedly. Last stderr:\n{tail}")
            line = line.strip()
            if not line or not line.startswith("{"):
                continue
            resp = json.loads(line)
            if "error" in resp:
                raise RuntimeError(f"KataGo error: {resp['error']}")
            if resp.get("id") == qid:
                return resp

    def query_batch(
        self,
        requests: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """
        Send a batch of analysis queries simultaneously so KataGo's multiple
        analysis threads + GPU nnMaxBatchSize run them in parallel (4x-6x faster on T4).
        Returns responses in the exact same order as `requests`.
        """
        if not requests:
            return []
        self.ensure_alive()
        assert self.proc and self.proc.stdin and self.proc.stdout

        qids: list[str] = []
        pending: set[str] = set()
        for item in requests:
            self._qid += 1
            qid = f"lv-{self._qid}"
            qids.append(qid)
            pending.add(qid)
            req: dict[str, Any] = {
                "id": qid,
                "rules": "chinese",
                "komi": 7.5,
                "boardXSize": item["board_size"],
                "boardYSize": item["board_size"],
                "initialStones": item["initial_stones"],
                "moves": item["moves"],
                "initialPlayer": item["to_play"],
                "maxVisits": item["visits"],
                "includePolicy": False,
                "overrideSettings": {
                    "reportAnalysisWinratesAs": "BLACK",
                },
            }
            allow_moves = item.get("allow_moves")
            if allow_moves:
                req["allowMoves"] = [
                    {"player": item["to_play"], "moves": allow_moves, "untilDepth": 1}
                ]
            self.proc.stdin.write(json.dumps(req) + "\n")
        self.proc.stdin.flush()

        responses: dict[str, dict[str, Any]] = {}
        while pending:
            line = self.proc.stdout.readline()
            if not line:
                tail = "\n".join(list(self.stderr_lines)[-20:])
                raise RuntimeError(f"KataGo exited unexpectedly. Last stderr:\n{tail}")
            line = line.strip()
            if not line or not line.startswith("{"):
                continue
            resp = json.loads(line)
            if "error" in resp:
                raise RuntimeError(f"KataGo error: {resp['error']}")
            rid = resp.get("id")
            if rid in pending:
                responses[rid] = resp
                pending.remove(rid)

        return [responses[qid] for qid in qids]

    def close(self) -> None:
        if self.proc is None:
            return
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
            self.proc.wait(timeout=15)
        except Exception:
            self.proc.kill()
        finally:
            self.proc = None


def side_score(black_score: float, side: str) -> float:
    return black_score if side == "B" else -black_score


def side_winrate(black_wr_pct: float, side: str) -> float:
    return black_wr_pct if side == "B" else (100.0 - black_wr_pct)


def merge_nodes(
    existing: list[dict[str, Any]], incoming: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Merge AI nodes into existing tree while strictly preserving teacher nodes & comments."""
    by_key: dict[tuple[Any, ...], dict[str, Any]] = {}
    ordered: list[dict[str, Any]] = []

    def node_key(n: dict[str, Any]) -> tuple[Any, ...]:
        if n.get("pass"):
            return (n["color"], "pass")
        return (n["color"], int(n["x"]), int(n["y"]))

    for node in existing:
        copy = dict(node)
        copy["children"] = list(node.get("children") or [])
        k = node_key(copy)
        by_key[k] = copy
        ordered.append(copy)

    for node in incoming:
        k = node_key(node)
        if k in by_key:
            target = by_key[k]
            if target.get("source") != "teacher":
                target["outcome"] = node.get("outcome", target.get("outcome"))
                if "blackWinrate" in node:
                    target["blackWinrate"] = node["blackWinrate"]
                if "blackScoreLead" in node:
                    target["blackScoreLead"] = node["blackScoreLead"]
            target["children"] = merge_nodes(
                target.get("children") or [], node.get("children") or []
            )
        else:
            by_key[k] = node
            ordered.append(node)

    return ordered


def expand_puzzle_variations(
    client: LocalVariationKataGoClient,
    puzzle: dict[str, Any],
    *,
    visits: int = 120,
    max_depth: int = 4,
    box_padding: int = 3,
    solver_right_branches: int = 2,
    solver_wrong_branches: int = 2,
    opponent_branches: int = 3,
    right_score_tol: float = 1.8,
    wrong_score_drop: float = 2.5,
    opponent_score_tol: float = 2.0,
    max_nodes: int = 120,
) -> list[dict[str, Any]]:
    """
    Fast level-by-level batched variation expander:
    - Branches at depths 0..min(max_depth-1, 2) using parallel `query_batch` bursts
      (typically ~3 GPU bursts / ~8-10 total queries per puzzle instead of 60-90 sequential).
    - Extends deeper plies (depth >= 3 up to max_depth) directly from KataGo's free `pv`
      with zero additional GPU queries.
    """
    board_size = int(puzzle["boardSize"])
    root_player = str(puzzle["toPlay"])
    initial_stones = [
        [str(s["color"]), xy_to_gtp(int(s["x"]), int(s["y"]), board_size)]
        for s in (puzzle.get("stones") or [])
    ]
    allow_moves = compute_local_allow_moves(puzzle, box_padding)
    node_budget = [0]

    def build_node(
        color: str,
        gtp: str,
        outcome: str,
        black_wr_pct: float,
        black_score: float,
        comment: str | None = None,
    ) -> dict[str, Any]:
        node_budget[0] += 1
        xy = gtp_to_xy(gtp, board_size)
        node: dict[str, Any] = {
            "color": color,
            "outcome": outcome,
            "blackWinrate": round(black_wr_pct, 1),
            "blackScoreLead": round(black_score, 1),
            "source": "ai",
            "children": [],
        }
        if xy is None:
            node["pass"] = True
        else:
            node["x"], node["y"] = xy
        if comment:
            node["comment"] = comment
        return node

    def append_pv_tail(
        parent_node: dict[str, Any],
        pv_tail: list[str],
        start_color: str,
        outcome: str,
        b_wr: float,
        b_sc: float,
        remaining_plies: int,
    ) -> None:
        cursor = parent_node
        cur_color = start_color
        for mv in pv_tail[:remaining_plies]:
            if node_budget[0] >= max_nodes or str(mv).upper() == "PASS":
                break
            child = build_node(cur_color, str(mv), outcome, b_wr, b_sc)
            cursor["children"].append(child)
            cursor = child
            cur_color = opposite(cur_color)

    if max_depth <= 0:
        return []

    # Branch via GPU queries on depths 0..branch_limit (max depth 2 -> 3 GPU bursts total!)
    branch_limit = min(max_depth - 1, 2)
    root_children: list[dict[str, Any]] = []

    # Frontier items: (target_children_list, moves_so_far, to_play, branch_outcome)
    frontier: list[tuple[list[dict[str, Any]], list[list[str]], str, str]] = [
        (root_children, [], root_player, "right")
    ]

    for depth in range(branch_limit + 1):
        if not frontier or node_budget[0] >= max_nodes:
            break

        batch_reqs = [
            {
                "board_size": board_size,
                "initial_stones": initial_stones,
                "moves": moves_so_far,
                "to_play": to_play,
                "allow_moves": allow_moves,
                "visits": visits,
            }
            for (_target, moves_so_far, to_play, _outcome) in frontier
        ]
        if hasattr(client, "query_batch"):
            resps = client.query_batch(batch_reqs)
        else:
            resps = [client.query(**req) for req in batch_reqs]

        next_frontier: list[tuple[list[dict[str, Any]], list[list[str]], str, str]] = []
        is_last_query_depth = depth == branch_limit

        for (target_list, moves_so_far, to_play, branch_outcome), resp in zip(frontier, resps):
            if node_budget[0] >= max_nodes:
                break
            infos = resp.get("moveInfos") or []
            if not infos:
                continue

            infos.sort(
                key=lambda m: (
                    side_score(float(m.get("scoreLead", 0.0)), to_play),
                    side_winrate(float(m.get("winrate", 0.5)) * 100.0, to_play),
                ),
                reverse=True,
            )
            best_side_score = side_score(float(infos[0].get("scoreLead", 0.0)), to_play)
            is_solver_turn = to_play == root_player

            if is_solver_turn:
                if branch_outcome == "right":
                    picked_right = 0
                    for info in infos:
                        if picked_right >= solver_right_branches or node_budget[0] >= max_nodes:
                            break
                        b_wr = float(info.get("winrate", 0.5)) * 100.0
                        b_sc = float(info.get("scoreLead", 0.0))
                        drop = best_side_score - side_score(b_sc, to_play)
                        if picked_right == 0 or drop <= right_score_tol:
                            gtp = str(info["move"])
                            note = (
                                f"AI 正解 (黑 {b_wr:.1f}%, {'黑' if b_sc >= 0 else '白'}+{abs(b_sc):.1f}目)"
                                if depth == 0
                                else None
                            )
                            node = build_node(to_play, gtp, "right", b_wr, b_sc, note)
                            target_list.append(node)
                            if is_last_query_depth:
                                pv = info.get("pv") or []
                                remaining = max_depth - depth - 1
                                if remaining > 0 and len(pv) >= 2:
                                    append_pv_tail(
                                        node, pv[1:], opposite(to_play), "right", b_wr, b_sc, remaining
                                    )
                            else:
                                next_frontier.append(
                                    (node["children"], moves_so_far + [[to_play, gtp]], opposite(to_play), "right")
                                )
                            picked_right += 1

                    # Tempting mistakes at depth 0 (and up to 1 at depth 2)
                    wrong_cap = solver_wrong_branches if depth == 0 else min(1, solver_wrong_branches)
                    if wrong_cap > 0:
                        picked_wrong = 0
                        wrong_candidates = sorted(
                            infos[1:],
                            key=lambda m: int(m.get("visits", 0)),
                            reverse=True,
                        )
                        for info in wrong_candidates:
                            if picked_wrong >= wrong_cap or node_budget[0] >= max_nodes:
                                break
                            b_wr = float(info.get("winrate", 0.5)) * 100.0
                            b_sc = float(info.get("scoreLead", 0.0))
                            drop = best_side_score - side_score(b_sc, to_play)
                            if drop < wrong_score_drop:
                                continue
                            gtp = str(info["move"])
                            node = build_node(
                                to_play,
                                gtp,
                                "wrong",
                                b_wr,
                                b_sc,
                                f"常见错着 (亏 {drop:.1f} 目)",
                            )
                            pv = info.get("pv") or []
                            if len(pv) >= 2 and node_budget[0] < max_nodes:
                                reply_node = build_node(
                                    opposite(to_play),
                                    str(pv[1]),
                                    "wrong",
                                    b_wr,
                                    b_sc,
                                    "AI 反击",
                                )
                                node["children"].append(reply_node)
                            target_list.append(node)
                            picked_wrong += 1
            else:
                max_opp = opponent_branches if depth <= 1 else 1
                picked_opp = 0
                for info in infos:
                    if picked_opp >= max_opp or node_budget[0] >= max_nodes:
                        break
                    b_wr = float(info.get("winrate", 0.5)) * 100.0
                    b_sc = float(info.get("scoreLead", 0.0))
                    drop = best_side_score - side_score(b_sc, to_play)
                    if picked_opp == 0 or drop <= opponent_score_tol:
                        gtp = str(info["move"])
                        node = build_node(to_play, gtp, branch_outcome, b_wr, b_sc)
                        target_list.append(node)
                        if is_last_query_depth:
                            pv = info.get("pv") or []
                            remaining = max_depth - depth - 1
                            if remaining > 0 and len(pv) >= 2:
                                append_pv_tail(
                                    node, pv[1:], opposite(to_play), branch_outcome, b_wr, b_sc, remaining
                                )
                        else:
                            next_frontier.append(
                                (node["children"], moves_so_far + [[to_play, gtp]], opposite(to_play), branch_outcome)
                            )
                        picked_opp += 1

        frontier = next_frontier

    return root_children


def atomic_write_json(path: Path, payload: Any) -> None:
    """Write JSON atomically via a temporary file so interrupted runs never corrupt output."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    tmp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_path, path)


def expand_pack_file(
    client: LocalVariationKataGoClient,
    input_path: Path,
    output_path: Path,
    *,
    visits: int = 150,
    max_depth: int = 6,
    box_padding: int = 3,
    solver_right_branches: int = 2,
    solver_wrong_branches: int = 2,
    opponent_branches: int = 3,
    right_score_tol: float = 1.8,
    wrong_score_drop: float = 2.5,
    opponent_score_tol: float = 2.0,
    max_nodes: int = 120,
) -> int:
    """Expand every puzzle in a drafts.json / candidates.json file and atomically write output."""
    raw = json.loads(input_path.read_text(encoding="utf-8-sig"))
    if isinstance(raw, list):
        puzzles = raw
    elif isinstance(raw, dict):
        puzzles = raw.get("puzzles") or raw.get("candidates") or []
    else:
        raise ValueError(f"{input_path.name}: expected JSON object or array")

    if not isinstance(puzzles, list) or len(puzzles) == 0:
        raise ValueError(f"{input_path.name}: contains 0 puzzles")

    t0 = time.time()
    for idx, puzzle in enumerate(puzzles, start=1):
        pid = puzzle.get("id", f"puzzle-{idx}")
        t_p = time.time()
        print(f"  [{idx}/{len(puzzles)}] Expanding local variations for {pid} ...", flush=True)
        ai_tree = expand_puzzle_variations(
            client,
            puzzle,
            visits=visits,
            max_depth=max_depth,
            box_padding=box_padding,
            solver_right_branches=solver_right_branches,
            solver_wrong_branches=solver_wrong_branches,
            opponent_branches=opponent_branches,
            right_score_tol=right_score_tol,
            wrong_score_drop=wrong_score_drop,
            opponent_score_tol=opponent_score_tol,
            max_nodes=max_nodes,
        )
        existing_tree = puzzle.get("moves") or []
        puzzle["moves"] = merge_nodes(existing_tree, ai_tree)
        print(f"    -> done in {time.time() - t_p:.1f}s", flush=True)

    pack = {
        "schemaVersion": 1,
        "licenseScope": "proprietary",
        "commercialUse": True,
        "puzzles": puzzles,
    }
    atomic_write_json(output_path, pack)
    print(f"  => Wrote {len(puzzles)} puzzle(s) to {output_path.name} in {time.time() - t0:.1f}s", flush=True)
    return len(puzzles)


def solved_output_name(input_name: str) -> str:
    stem = Path(input_name).stem
    if stem.endswith("_solved"):
        return f"{stem}.json"
    return f"{stem}_solved.json"


def joseki_output_name(input_name: str) -> str:
    stem = Path(input_name).stem
    if stem.endswith("_joseki"):
        return f"{stem}.json"
    return f"{stem}_joseki.json"


def expand_joseki_top5_variations(
    client: LocalVariationKataGoClient,
    puzzle: dict[str, Any],
    *,
    visits: int = 400,
    top_n: int = 5,
    target_depth: int = 12,
    box_padding: int = 4,
    score_tol: float = 2.5,
    trick_branches: int = 2,
    trick_score_drop: float = 2.5,
    max_nodes: int = 150,
) -> list[dict[str, Any]]:
    """
    Task 03 (Joseki Lecture mode): finds up to `top_n` (default 5) mainstream
    local corner continuations and extends each mainline to `target_depth` (10-14 plies)
    so teachers can walk through all major joseki lines in class without node explosion.
    Also attaches up to `trick_branches` tempting trap/blunder refutations.
    """
    board_size = int(puzzle["boardSize"])
    root_player = str(puzzle["toPlay"])
    initial_stones = [
        [str(s["color"]), xy_to_gtp(int(s["x"]), int(s["y"]), board_size)]
        for s in (puzzle.get("stones") or [])
    ]
    allow_moves = compute_local_allow_moves(puzzle, box_padding)
    node_budget = [0]

    def make_node(
        color: str,
        gtp: str,
        outcome: str,
        black_wr_pct: float | None = None,
        black_score: float | None = None,
        comment: str | None = None,
    ) -> dict[str, Any]:
        node_budget[0] += 1
        xy = gtp_to_xy(gtp, board_size)
        node: dict[str, Any] = {
            "color": color,
            "outcome": outcome,
            "source": "ai",
            "children": [],
        }
        if black_wr_pct is not None:
            node["blackWinrate"] = round(black_wr_pct, 1)
        if black_score is not None:
            node["blackScoreLead"] = round(black_score, 1)
        if xy is None:
            node["pass"] = True
        else:
            node["x"], node["y"] = xy
        if comment:
            node["comment"] = comment
        return node

    root_resp = client.query(
        board_size=board_size,
        initial_stones=initial_stones,
        moves=[],
        to_play=root_player,
        allow_moves=allow_moves,
        visits=visits,
    )
    infos = root_resp.get("moveInfos") or []
    if not infos:
        return []

    infos.sort(
        key=lambda m: (
            side_score(float(m.get("scoreLead", 0.0)), root_player),
            side_winrate(float(m.get("winrate", 0.5)) * 100.0, root_player),
        ),
        reverse=True,
    )
    best_side_score = side_score(float(infos[0].get("scoreLead", 0.0)), root_player)

    # Pick up to top_n mainstream local moves within score_tol
    selected_main: list[dict[str, Any]] = []
    seen_root: set[str] = set()
    for info in infos:
        if len(selected_main) >= top_n:
            break
        gtp = str(info["move"]).upper()
        if gtp == "PASS" or gtp in seen_root:
            continue
        b_sc = float(info.get("scoreLead", 0.0))
        drop = best_side_score - side_score(b_sc, root_player)
        if len(selected_main) == 0 or drop <= score_tol:
            selected_main.append(info)
            seen_root.add(gtp)

    # Extend all short mainlines in parallel batches (instead of sequential per-line loops)
    follow_visits = max(60, visits // 3)
    line_states: list[dict[str, Any]] = []
    for rank_idx, info in enumerate(selected_main, start=1):
        gtp0 = str(info["move"])
        b_wr = float(info.get("winrate", 0.5)) * 100.0
        b_sc = float(info.get("scoreLead", 0.0))
        lead_str = f"{'黑' if b_sc >= 0 else '白'}+{abs(b_sc):.1f}目"
        pv_moves: list[str] = [str(m) for m in (info.get("pv") or [gtp0])]
        if not pv_moves or pv_moves[0].upper() != gtp0.upper():
            pv_moves = [gtp0] + pv_moves
        line_states.append(
            {
                "label": f"主流变化 #{rank_idx} (黑 {b_wr:.1f}%, {lead_str})",
                "b_wr": b_wr,
                "b_sc": b_sc,
                "pv": pv_moves,
                "done": len(pv_moves) >= target_depth,
            }
        )

    for _round in range(6):
        need_ext = [st for st in line_states if not st["done"] and len(st["pv"]) < target_depth]
        if not need_ext:
            break
        batch_reqs: list[dict[str, Any]] = []
        turn_colors: list[str] = []
        for st in need_ext:
            seq_so_far: list[list[str]] = []
            cur = root_player
            for mv in st["pv"]:
                seq_so_far.append([cur, mv])
                cur = opposite(cur)
            turn_colors.append(cur)
            batch_reqs.append(
                {
                    "board_size": board_size,
                    "initial_stones": initial_stones,
                    "moves": seq_so_far,
                    "to_play": cur,
                    "allow_moves": allow_moves,
                    "visits": follow_visits,
                }
            )
        if hasattr(client, "query_batch"):
            ext_resps = client.query_batch(batch_reqs)
        else:
            ext_resps = [client.query(**req) for req in batch_reqs]

        for st, cur, ext_resp in zip(need_ext, turn_colors, ext_resps):
            ext_infos = ext_resp.get("moveInfos") or []
            if not ext_infos:
                st["done"] = True
                continue
            ext_infos.sort(
                key=lambda m: side_score(float(m.get("scoreLead", 0.0)), cur),
                reverse=True,
            )
            ext_pv = [str(m) for m in (ext_infos[0].get("pv") or [ext_infos[0]["move"]])]
            if not ext_pv or ext_pv[0].upper() == "PASS":
                st["done"] = True
                continue
            st["pv"].extend(ext_pv)
            if len(st["pv"]) >= target_depth:
                st["done"] = True

    roots: list[dict[str, Any]] = []
    for st in line_states:
        if node_budget[0] >= max_nodes:
            break
        pv_moves = st["pv"][:target_depth]
        root_node = make_node(root_player, pv_moves[0], "right", st["b_wr"], st["b_sc"], st["label"])
        cursor_node = root_node
        cur_color = opposite(root_player)
        for mv in pv_moves[1:]:
            if node_budget[0] >= max_nodes or mv.upper() == "PASS":
                break
            child = make_node(cur_color, mv, "right", st["b_wr"], st["b_sc"])
            cursor_node["children"].append(child)
            cursor_node = child
            cur_color = opposite(cur_color)
        roots.append(root_node)

    # Also capture up to trick_branches tempting mistakes/traps with AI refutation
    if trick_branches > 0:
        wrong_cands = sorted(
            (m for m in infos if str(m.get("move", "")).upper() not in seen_root),
            key=lambda m: int(m.get("visits", 0)),
            reverse=True,
        )
        added_tricks = 0
        for info in wrong_cands:
            if added_tricks >= trick_branches or node_budget[0] >= max_nodes:
                break
            b_wr = float(info.get("winrate", 0.5)) * 100.0
            b_sc = float(info.get("scoreLead", 0.0))
            drop = best_side_score - side_score(b_sc, root_player)
            if drop < trick_score_drop:
                continue
            gtp = str(info["move"])
            t_node = make_node(
                root_player,
                gtp,
                "wrong",
                b_wr,
                b_sc,
                f"常见骗招/错着 (亏 {drop:.1f} 目)",
            )
            pv = info.get("pv") or []
            cur_color = opposite(root_player)
            cursor_node = t_node
            for mv in pv[1:4]:
                if node_budget[0] >= max_nodes or str(mv).upper() == "PASS":
                    break
                r_node = make_node(
                    cur_color,
                    str(mv),
                    "wrong",
                    b_wr,
                    b_sc,
                    "AI 反击" if cur_color != root_player else None,
                )
                cursor_node["children"].append(r_node)
                cursor_node = r_node
                cur_color = opposite(cur_color)
            roots.append(t_node)
            added_tricks += 1

    return roots


def expand_joseki_pack_file(
    client: LocalVariationKataGoClient,
    input_path: Path,
    output_path: Path,
    *,
    visits: int = 400,
    top_n: int = 5,
    target_depth: int = 12,
    box_padding: int = 4,
    score_tol: float = 2.5,
    trick_branches: int = 2,
    trick_score_drop: float = 2.5,
    max_nodes: int = 150,
) -> int:
    """Expand Top-N deep joseki mainlines for every puzzle in a JSON pack."""
    raw = json.loads(input_path.read_text(encoding="utf-8-sig"))
    if isinstance(raw, list):
        puzzles = raw
    elif isinstance(raw, dict):
        puzzles = raw.get("puzzles") or raw.get("candidates") or []
    else:
        raise ValueError(f"{input_path.name}: expected JSON object or array")

    if not isinstance(puzzles, list) or len(puzzles) == 0:
        raise ValueError(f"{input_path.name}: contains 0 puzzles")

    t0 = time.time()
    for idx, puzzle in enumerate(puzzles, start=1):
        raw_id = str(puzzle.get("id") or f"joseki-{idx}").strip()
        pid = raw_id if raw_id.endswith("-joseki") else f"{raw_id}-joseki"
        puzzle["id"] = pid
        puzzle["kind"] = "study"
        t_p = time.time()
        print(
            f"  [{idx}/{len(puzzles)}] Expanding Top-{top_n} joseki mainlines ({target_depth} plies) for {pid} ...",
            flush=True,
        )
        ai_tree = expand_joseki_top5_variations(
            client,
            puzzle,
            visits=visits,
            top_n=top_n,
            target_depth=target_depth,
            box_padding=box_padding,
            score_tol=score_tol,
            trick_branches=trick_branches,
            trick_score_drop=trick_score_drop,
            max_nodes=max_nodes,
        )
        existing_tree = puzzle.get("moves") or []
        puzzle["moves"] = merge_nodes(existing_tree, ai_tree)
        # Ensure fresh blank joseki drafts have at least top #1 move in rightMoves
        if not puzzle.get("rightMoves"):
            first_right = next((n for n in ai_tree if n.get("outcome") == "right" and "x" in n), None)
            if first_right:
                puzzle["rightMoves"] = [{"x": first_right["x"], "y": first_right["y"]}]
        print(f"    -> done in {time.time() - t_p:.1f}s ({len(ai_tree)} root branches)", flush=True)

    pack = {
        "schemaVersion": 1,
        "licenseScope": "proprietary",
        "commercialUse": True,
        "puzzles": puzzles,
    }
    atomic_write_json(output_path, pack)
    print(f"  => Wrote {len(puzzles)} joseki lecture(s) to {output_path.name} in {time.time() - t0:.1f}s", flush=True)
    return len(puzzles)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Expand corner/local variation trees for Fun with Go Academy drafts.json using KataGo."
    )
    parser.add_argument("--input", required=True, help="Input drafts.json or candidates.json")
    parser.add_argument("--output", required=True, help="Output puzzles_solved.json")
    parser.add_argument("--katago", required=True, help="Path to katago executable")
    parser.add_argument("--model", required=True, help="Path to KataGo .bin.gz model")
    parser.add_argument("--config", required=True, help="Path to KataGo analysis.cfg")
    parser.add_argument("--visits", type=int, default=150)
    parser.add_argument("--max-depth", type=int, default=6)
    parser.add_argument("--box-padding", type=int, default=3)
    parser.add_argument("--right-branches", type=int, default=2)
    parser.add_argument("--wrong-branches", type=int, default=2)
    parser.add_argument("--opponent-branches", type=int, default=3)
    parser.add_argument("--right-score-tol", type=float, default=1.8)
    parser.add_argument("--wrong-score-drop", type=float, default=2.5)
    parser.add_argument("--opponent-score-tol", type=float, default=2.0)
    parser.add_argument("--max-nodes", type=int, default=120)
    args = parser.parse_args()

    with LocalVariationKataGoClient(
        Path(args.katago), Path(args.model), Path(args.config)
    ) as client:
        expand_pack_file(
            client,
            Path(args.input),
            Path(args.output),
            visits=args.visits,
            max_depth=args.max_depth,
            box_padding=args.box_padding,
            solver_right_branches=args.right_branches,
            solver_wrong_branches=args.wrong_branches,
            opponent_branches=args.opponent_branches,
            right_score_tol=args.right_score_tol,
            wrong_score_drop=args.wrong_score_drop,
            opponent_score_tol=args.opponent_score_tol,
            max_nodes=args.max_nodes,
        )


if __name__ == "__main__":
    main()

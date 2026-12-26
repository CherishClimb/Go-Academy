#!/usr/bin/env python3
"""
Fun with Go Academy — Colab KataGo Corner Variation Tree Expander
=================================================================

Takes a drafts.json (exported from /author) and uses KataGo's Analysis Engine
with `allowMoves` locked to the local corner/fight bounding box to automatically
expand branching right variations, opponent resistances, and wrong refutations
into `puzzle.moves[]` (`VariationMoveNode[]`), outputting `puzzles_solved.json`
ready to import straight back into `/author`.

Quick Usage in Google Colab (after KataGo binary + model are installed):
------------------------------------------------------------------------
  !python colab_expand_corner_variations.py \
      --input drafts.json \
      --output puzzles_solved.json \
      --katago /content/katago \
      --model /content/kata1.bin.gz \
      --config /content/analysis.cfg \
      --visits 150 \
      --max-depth 6 \
      --box-padding 3

Key features:
- Restricts KataGo search to the local corner area (`allowMoves`) so AI focuses
  on corner life/death & joseki variations instead of tenuki.
- Expands multiple strong opponent replies (`--opponent-branches 3`) and
  tempting student mistakes (`--wrong-branches 2`) with refutation sequences.
- Preserves any existing teacher-authored branches (`source: "teacher"`) intact.
- Caps total nodes per puzzle (`--max-nodes 120`, strictly below Academy's 400
  node validator limit & Firestore Spark document size limit).
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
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


def compute_local_allow_moves(
    puzzle: dict[str, Any], padding: int
) -> list[str]:
    """Compute a local bounding box of GTP coordinates around answer/focal moves."""
    board_size = int(puzzle["boardSize"])
    focal: list[tuple[int, int]] = []

    for key in ("rightMoves", "wrongMoves"):
        for ans in puzzle.get(key) or []:
            if "x" in ans and "y" in ans:
                focal.append((int(ans["x"]), int(ans["y"])))

    def collect_tree(nodes: list[dict[str, Any]]) -> None:
        for n in nodes:
            if not n.get("pass") and "x" in n and "y" in n:
                focal.append((int(n["x"]), int(n["y"])))
            collect_tree(n.get("children") or [])

    collect_tree(puzzle.get("moves") or [])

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

    # Expand to include nearby stones inside the corner region (+1 margin)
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

    # Snap to nearest edge if within 2 lines of the board edge (corners/sides)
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


class KataGoAnalysisClient:
    """Minimal synchronous wrapper around `katago analysis` JSON line protocol."""

    def __init__(self, katago_bin: str, model_path: str, config_path: str) -> None:
        self.proc = subprocess.Popen(
            [katago_bin, "analysis", "-model", model_path, "-config", config_path],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=sys.stderr,
            text=True,
            bufsize=1,
        )
        self._qid = 0

    def query(
        self,
        board_size: int,
        initial_stones: list[list[str]],
        moves: list[list[str]],
        to_play: str,
        allow_moves: list[str],
        visits: int,
    ) -> dict[str, Any]:
        assert self.proc.stdin and self.proc.stdout
        self._qid += 1
        req: dict[str, Any] = {
            "id": f"q-{self._qid}",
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

        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("KataGo analysis process exited unexpectedly.")
        resp = json.loads(line)
        if "error" in resp:
            raise RuntimeError(f"KataGo error: {resp['error']}")
        return resp

    def close(self) -> None:
        if self.proc.stdin:
            self.proc.stdin.close()
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()


def side_score(black_score: float, side: str) -> float:
    return black_score if side == "B" else -black_score


def side_winrate(black_wr_pct: float, side: str) -> float:
    return black_wr_pct if side == "B" else (100.0 - black_wr_pct)


def merge_nodes(
    existing: list[dict[str, Any]], incoming: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Merge AI nodes into existing tree while preserving teacher nodes & comments."""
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
            # Preserve teacher comment/outcome; merge deeper children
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
    client: KataGoAnalysisClient,
    puzzle: dict[str, Any],
    *,
    visits: int,
    max_depth: int,
    box_padding: int,
    solver_right_branches: int,
    solver_wrong_branches: int,
    opponent_branches: int,
    right_score_tol: float,
    wrong_score_drop: float,
    opponent_score_tol: float,
    max_nodes: int,
) -> list[dict[str, Any]]:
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

    def expand(
        moves_so_far: list[list[str]],
        to_play: str,
        depth: int,
        branch_outcome: str,
    ) -> list[dict[str, Any]]:
        if depth >= max_depth or node_budget[0] >= max_nodes:
            return []

        resp = client.query(
            board_size=board_size,
            initial_stones=initial_stones,
            moves=moves_so_far,
            to_play=to_play,
            allow_moves=allow_moves,
            visits=visits,
        )
        infos = resp.get("moveInfos") or []
        if not infos:
            return []

        # Sort by best scoreLead for side-to-move
        infos.sort(
            key=lambda m: (
                side_score(float(m.get("scoreLead", 0.0)), to_play),
                side_winrate(float(m.get("winrate", 0.5)) * 100.0, to_play),
            ),
            reverse=True,
        )

        best_info = infos[0]
        best_side_score = side_score(float(best_info.get("scoreLead", 0.0)), to_play)
        is_solver_turn = to_play == root_player
        result_nodes: list[dict[str, Any]] = []

        if is_solver_turn:
            # 1) Correct/acceptable moves (only on a 'right' path)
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
                        node["children"] = expand(
                            moves_so_far + [[to_play, gtp]],
                            opposite(to_play),
                            depth + 1,
                            "right",
                        )
                        result_nodes.append(node)
                        picked_right += 1

                # 2) Tempting wrong moves at shallow depth (root or ply 2)
                if depth <= 2 and solver_wrong_branches > 0:
                    picked_wrong = 0
                    # Prefer moves KataGo actually visited (tempting human candidates)
                    wrong_candidates = sorted(
                        infos[1:],
                        key=lambda m: int(m.get("visits", 0)),
                        reverse=True,
                    )
                    for info in wrong_candidates:
                        if picked_wrong >= solver_wrong_branches or node_budget[0] >= max_nodes:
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
                        # Add 1-2 ply refutation so students see why it fails
                        pv = info.get("pv") or []
                        if len(pv) >= 2 and node_budget[0] < max_nodes:
                            reply_gtp = str(pv[1])
                            reply_node = build_node(
                                opposite(to_play),
                                reply_gtp,
                                "wrong",
                                b_wr,
                                b_sc,
                                "AI 反击",
                            )
                            node["children"].append(reply_node)
                        result_nodes.append(node)
                        picked_wrong += 1
        else:
            # Opponent turn: branch on strongest local counter-moves
            max_opp = opponent_branches if depth <= 2 else 1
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
                    node["children"] = expand(
                        moves_so_far + [[to_play, gtp]],
                        opposite(to_play),
                        depth + 1,
                        branch_outcome,
                    )
                    result_nodes.append(node)
                    picked_opp += 1

        return result_nodes

    return expand([], root_player, 0, "right")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Expand corner variation trees for Fun with Go Academy drafts.json using KataGo."
    )
    parser.add_argument("--input", required=True, help="Input drafts.json or candidates.json")
    parser.add_argument("--output", required=True, help="Output puzzles_solved.json")
    parser.add_argument("--katago", required=True, help="Path to katago executable")
    parser.add_argument("--model", required=True, help="Path to KataGo .bin.gz model")
    parser.add_argument("--config", required=True, help="Path to KataGo analysis.cfg")
    parser.add_argument("--visits", type=int, default=150, help="KataGo visits per node (default: 150)")
    parser.add_argument("--max-depth", type=int, default=6, help="Max plies to expand (default: 6)")
    parser.add_argument("--box-padding", type=int, default=3, help="Local corner allowMoves padding (default: 3)")
    parser.add_argument("--right-branches", type=int, default=2, help="Max right branches per solver turn (default: 2)")
    parser.add_argument("--wrong-branches", type=int, default=2, help="Max tempting wrong branches at shallow depth (default: 2)")
    parser.add_argument("--opponent-branches", type=int, default=3, help="Max opponent resistance branches (default: 3)")
    parser.add_argument("--right-score-tol", type=float, default=1.8, help="Score tolerance (pts) for alternate right moves")
    parser.add_argument("--wrong-score-drop", type=float, default=2.5, help="Min score loss (pts) to label a tempting mistake")
    parser.add_argument("--opponent-score-tol", type=float, default=2.0, help="Score tolerance (pts) for opponent replies")
    parser.add_argument("--max-nodes", type=int, default=120, help="Max tree nodes per puzzle (default: 120, limit: 400)")
    args = parser.parse_args()

    raw = json.loads(Path(args.input).read_text(encoding="utf-8-sig"))
    if isinstance(raw, list):
        puzzles = raw
        pack: dict[str, Any] = {
            "schemaVersion": 1,
            "licenseScope": "proprietary",
            "commercialUse": True,
            "puzzles": puzzles,
        }
    else:
        puzzles = raw.get("puzzles") or raw.get("candidates") or []
        pack = {
            "schemaVersion": 1,
            "licenseScope": "proprietary",
            "commercialUse": True,
            "puzzles": puzzles,
        }

    client = KataGoAnalysisClient(args.katago, args.model, args.config)
    try:
        for idx, puzzle in enumerate(puzzles, start=1):
            pid = puzzle.get("id", f"puzzle-{idx}")
            print(f"[{idx}/{len(puzzles)}] Expanding local variations for {pid} ...")
            ai_tree = expand_puzzle_variations(
                client,
                puzzle,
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
            existing_tree = puzzle.get("moves") or []
            puzzle["moves"] = merge_nodes(existing_tree, ai_tree)
    finally:
        client.close()

    Path(args.output).write_text(
        json.dumps(pack, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(f"Done! Wrote {len(puzzles)} puzzle(s) with corner variation trees to {args.output}")


if __name__ == "__main__":
    main()

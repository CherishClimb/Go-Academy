"""Two-pass KataGo GPU analyzer that produces Fun with Go Academy GameKeyMoment[] entries."""

from __future__ import annotations

from collections import deque
import json
import os
import select
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from sgf_core import (
    build_board_snapshots,
    gtp_to_xy,
    opposite,
    parse_sgf_mainline,
    xy_to_gtp,
)


class KataGoGpuEngine:
    """Thread-safe persistent KataGo analysis engine running on Cloud Run NVIDIA L4 GPU."""

    def __init__(self, katago_bin: Path, model_path: Path, config_path: Path) -> None:
        self.katago_bin = katago_bin
        self.model_path = model_path
        self.config_path = config_path
        self.proc: subprocess.Popen | None = None
        self.stderr_tail: deque[str] = deque(maxlen=100)
        self._lock = threading.Lock()
        self._qid = 0

    def _start(self) -> None:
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

        def _drain_stderr() -> None:
            assert self.proc and self.proc.stderr
            for line in self.proc.stderr:
                cleaned = line.rstrip()
                self.stderr_tail.append(cleaned)
                print(f"[katago] {cleaned}", file=sys.stderr, flush=True)

        threading.Thread(target=_drain_stderr, daemon=True).start()

    def _ensure_alive(self) -> None:
        if self.proc is None or self.proc.poll() is not None:
            self.close()
            self._start()

    def close(self) -> None:
        if self.proc is not None:
            try:
                if self.proc.stdin:
                    self.proc.stdin.close()
                self.proc.wait(timeout=3)
            except Exception:
                self.proc.kill()
            finally:
                self.proc = None

    def _readline_with_timeout(self, deadline: float) -> str:
        assert self.proc and self.proc.stdout
        if os.name == "posix":
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Timed out waiting for KataGo response.")
            ready, _, _ = select.select([self.proc.stdout], [], [], remaining)
            if not ready:
                raise TimeoutError("Timed out waiting for KataGo response.")
        return self.proc.stdout.readline()

    def query_turns(
        self,
        *,
        game: dict[str, Any],
        analyze_turns: list[int],
        max_visits: int,
        timeout_sec: float = 180.0,
    ) -> dict[int, dict[str, Any]]:
        """Runs a single batched KataGo analysis query for `analyze_turns` (0-based)."""
        if not analyze_turns:
            return {}

        with self._lock:
            self._ensure_alive()
            assert self.proc and self.proc.stdin and self.proc.stdout
            self._qid += 1
            qid = f"cr-{self._qid}"

            size = int(game["boardSize"])
            initial_stones = [
                [col, xy_to_gtp(x, y, size)] for col, x, y in game["initialStones"]
            ]
            moves = [[m["color"], m["gtp"]] for m in game["moves"]]
            initial_player = game["moves"][0]["color"] if game["moves"] else "B"

            req: dict[str, Any] = {
                "id": qid,
                "rules": game["rules"],
                "komi": game["komi"],
                "boardXSize": size,
                "boardYSize": size,
                "initialPlayer": initial_player,
                "initialStones": initial_stones,
                "moves": moves,
                "analyzeTurns": analyze_turns,
                "maxVisits": max_visits,
                "includePolicy": False,
                "overrideSettings": {
                    "reportAnalysisWinratesAs": "BLACK",
                },
            }

            self.proc.stdin.write(json.dumps(req) + "\n")
            self.proc.stdin.flush()

            results: dict[int, dict[str, Any]] = {}
            expected = set(analyze_turns)
            deadline = time.monotonic() + timeout_sec

            while len(results) < len(expected):
                try:
                    line = self._readline_with_timeout(deadline)
                except TimeoutError as exc:
                    tail = "\n".join(list(self.stderr_tail)[-20:])
                    self.close()
                    raise RuntimeError(
                        f"KataGo timed out after {int(timeout_sec)}s "
                        f"({len(results)}/{len(expected)} turns done).\n{tail}"
                    ) from exc

                if not line:
                    tail = "\n".join(list(self.stderr_tail)[-20:])
                    self.close()
                    raise RuntimeError(f"KataGo process terminated unexpectedly:\n{tail}")
                line = line.strip()
                if not line:
                    continue
                try:
                    resp = json.loads(line)
                except json.JSONDecodeError:
                    print(f"[katago-stdout] {line[:200]}", file=sys.stderr, flush=True)
                    continue

                if "error" in resp:
                    raise RuntimeError(f"KataGo error: {resp['error']}")
                if resp.get("id") != qid:
                    continue
                if resp.get("isDuringSearch"):
                    continue
                turn_num = resp.get("turnNumber")
                if isinstance(turn_num, int) and turn_num in expected:
                    results[turn_num] = resp
                elif resp.get("noResults"):
                    break

            return results


def _mover_winrate(black_wr: float, mover_color: str) -> float:
    return black_wr if mover_color == "B" else (1.0 - black_wr)


def _mover_score_lead(black_lead: float, mover_color: str) -> float:
    return black_lead if mover_color == "B" else -black_lead


def _stage_for_move(move_number: int, total_moves: int, board_size: int) -> str:
    if board_size == 9:
        if move_number <= 14:
            return "布局"
        if move_number >= max(35, int(total_moves * 0.72)):
            return "收官"
        return "中盘"
    if move_number <= 45:
        return "布局"
    if move_number >= max(150, int(total_moves * 0.75)):
        return "收官"
    return "中盘"


def _pv_to_variation_tree(
    *,
    pv: list[str],
    start_color: str,
    board_size: int,
    outcome: str,
    max_len: int,
    black_winrate: float | None = None,
    black_score_lead: float | None = None,
) -> dict[str, Any] | None:
    """Builds a linear VariationMoveNode chain from a KataGo PV list."""
    nodes: list[dict[str, Any]] = []
    color = start_color
    for idx, gtp in enumerate(pv[:max_len]):
        xy = gtp_to_xy(gtp, board_size)
        node: dict[str, Any] = {
            "color": color,
            "outcome": outcome,
            "source": "ai",
            "children": [],
        }
        if xy is None:
            node["pass"] = True
        else:
            node["x"] = xy[0]
            node["y"] = xy[1]
        if idx == 0:
            if black_winrate is not None:
                node["blackWinrate"] = round(black_winrate * 100.0, 1)
            if black_score_lead is not None:
                node["blackScoreLead"] = round(black_score_lead, 1)
        nodes.append(node)
        color = opposite(color)

    if not nodes:
        return None
    for i in range(len(nodes) - 1):
        nodes[i]["children"] = [nodes[i + 1]]
    return nodes[0]


def select_key_turns_from_pass1(
    *,
    game: dict[str, Any],
    pass1: dict[int, dict[str, Any]],
    category: str,
    max_moments: int = 5,
    min_move_gap: int = 5,
) -> list[tuple[int, str, float]]:
    """
    Selects up to `max_moments` highest-impact turns (0-based turn index -> before move #turn+1).
    Returns sorted list of `(turn_index, kind, impact_score)` where kind is 'mistake' | 'brilliant'.
    """
    moves = game["moves"]
    total = len(moves)
    is_high_dan = category in ("pro", "teacher")
    wr_drop_min = 0.05 if is_high_dan else 0.10
    score_drop_min = 1.5 if is_high_dan else 3.0
    solo_score_min = 2.5 if is_high_dan else 4.0
    start_turn = 4 if int(game["boardSize"]) == 9 else 8

    # Detect garbage time after move 100 (10 consecutive turns >= 96% decisive)
    garbage_cutoff = total
    if int(game["boardSize"]) == 19 and total > 115:
        streak = 0
        for t in range(100, total):
            r = pass1.get(t)
            if not r:
                continue
            bwr = float(r.get("rootInfo", {}).get("winrate", 0.5))
            if bwr >= 0.96 or bwr <= 0.04:
                streak += 1
                if streak >= 10:
                    garbage_cutoff = t - 9
                    break
            else:
                streak = 0

    candidates: list[tuple[int, str, float]] = []
    fallback_candidates: list[tuple[int, str, float]] = []
    for t in range(start_turn, min(total, garbage_cutoff)):
        mv = moves[t]
        if mv["pass"]:
            continue
        before = pass1.get(t)
        after = pass1.get(t + 1)
        if not before or not after:
            continue

        mover = mv["color"]
        b_root = before.get("rootInfo", {})
        a_root = after.get("rootInfo", {})
        wr_before = _mover_winrate(float(b_root.get("winrate", 0.5)), mover)
        wr_after = _mover_winrate(float(a_root.get("winrate", 0.5)), mover)
        sc_before = _mover_score_lead(float(b_root.get("scoreLead", 0.0)), mover)
        sc_after = _mover_score_lead(float(a_root.get("scoreLead", 0.0)), mover)

        wr_drop = max(0.0, wr_before - wr_after)
        sc_drop = max(0.0, sc_before - sc_after)

        # Check mistake (问题手): either combined winrate+score drop OR clear score loss even when winrate is saturated
        if (wr_drop >= wr_drop_min and sc_drop >= score_drop_min) or sc_drop >= solo_score_min:
            impact = wr_drop * 100.0 + sc_drop * 1.8
            candidates.append((t, "mistake", impact))
            continue

        # Check brilliant move (妙手): played top-1 move, clearly better than 2nd best
        move_infos = before.get("moveInfos") or []
        brilliant_hit = False
        if len(move_infos) >= 2:
            top1 = move_infos[0]
            top2 = move_infos[1]
            if (top1.get("move") or "").upper() == mv["gtp"].upper():
                wr1 = _mover_winrate(float(top1.get("winrate", 0.5)), mover)
                wr2 = _mover_winrate(float(top2.get("winrate", 0.5)), mover)
                sc1 = _mover_score_lead(float(top1.get("scoreLead", 0.0)), mover)
                sc2 = _mover_score_lead(float(top2.get("scoreLead", 0.0)), mover)
                gap_wr = wr1 - wr2
                gap_sc = sc1 - sc2
                if (gap_wr >= wr_drop_min and gap_sc >= score_drop_min) or gap_sc >= solo_score_min:
                    impact = gap_wr * 95.0 + gap_sc * 1.5
                    candidates.append((t, "brilliant", impact))
                    brilliant_hit = True

        # Keep meaningful secondary swings so we always top up to `max_moments` (e.g. 5) in tight high-dan games
        if not brilliant_hit and (wr_drop >= 0.02 or sc_drop >= 1.0):
            fallback_candidates.append((t, "mistake", wr_drop * 100.0 + sc_drop * 1.8))

    # Greedy selection by impact with minimum spacing
    candidates.sort(key=lambda item: item[2], reverse=True)
    picked: list[tuple[int, str, float]] = []
    for item in candidates:
        if any(abs(item[0] - prev[0]) < min_move_gap for prev in picked):
            continue
        picked.append(item)
        if len(picked) >= max_moments:
            break

    # Top up to `max_moments` if primary threshold yielded fewer than requested
    if len(picked) < max_moments and fallback_candidates:
        fallback_candidates.sort(key=lambda item: item[2], reverse=True)
        for item in fallback_candidates:
            if any(abs(item[0] - prev[0]) < min_move_gap for prev in picked):
                continue
            picked.append(item)
            if len(picked) >= max_moments:
                break

    picked.sort(key=lambda item: item[0])
    return picked


def build_key_moment_from_deep(
    *,
    analysis_id: str,
    game: dict[str, Any],
    stones_before: list[dict[str, Any]],
    turn_index: int,
    kind: str,
    deep_before: dict[str, Any],
    deep_after: dict[str, Any] | None,
    category: str,
) -> dict[str, Any] | None:
    """Converts deep KataGo analysis for 1 turn into an Academy GameKeyMoment dict."""
    board_size = int(game["boardSize"])
    mv = game["moves"][turn_index]
    mover = mv["color"]
    move_number = turn_index + 1
    move_infos = deep_before.get("moveInfos") or []
    if not move_infos:
        return None

    top1 = move_infos[0]
    top1_wr = _mover_winrate(float(top1.get("winrate", 0.5)), mover)
    top1_sc = _mover_score_lead(float(top1.get("scoreLead", 0.0)), mover)

    right_moves: list[dict[str, Any]] = []
    wrong_moves: list[dict[str, Any]] = []
    seen_coords: set[tuple[int, int]] = set()

    # 1) Best move(s) -> Green A..E (up to 5 within 3% winrate & 1.5 pts of top1)
    # Note: Full 20-move PVs are stored flat in rightMoves[].pv / wrongMoves[].pv
    # (Firestore max nesting depth is 20, so deep recursive `moves.children` chains
    # > 7 ply are rejected by Firestore with 400 Invalid Nested Entity; the Academy UI's
    # buildUnifiedMoveTree() builds the full 20-move tree directly from rightMoves/wrongMoves.)
    for info in move_infos:
        if len(right_moves) >= 5:
            break
        gtp = (info.get("move") or "").upper()
        xy = gtp_to_xy(gtp, board_size)
        if not xy or xy in seen_coords:
            continue
        wr_m = _mover_winrate(float(info.get("winrate", 0.5)), mover)
        sc_m = _mover_score_lead(float(info.get("scoreLead", 0.0)), mover)
        if len(right_moves) > 0 and (top1_wr - wr_m > 0.03 or top1_sc - sc_m > 1.5):
            break
        seen_coords.add(xy)
        pv = list(info.get("pv") or [gtp])
        right_moves.append(
            {
                "x": xy[0],
                "y": xy[1],
                "gtp": gtp,
                "winrate": round(wr_m * 100.0, 1),
                "scoreLead": round(sc_m, 1),
                "pv": pv[:20],
            }
        )

    if not right_moves:
        return None

    # 2) Played blunder refutation (if mistake and not already in right_moves)
    played_xy = None if mv["pass"] else (int(mv["x"]), int(mv["y"]))
    if kind == "mistake" and played_xy and played_xy not in seen_coords:
        seen_coords.add(played_xy)
        ref_pv = [mv["gtp"]]
        b_wr_after = float(
            (deep_after or {}).get("rootInfo", {}).get("winrate", 0.5)
        )
        b_sc_after = float(
            (deep_after or {}).get("rootInfo", {}).get("scoreLead", 0.0)
        )
        after_infos = (deep_after or {}).get("moveInfos") or []
        if after_infos:
            ref_pv.extend(list(after_infos[0].get("pv") or [])[:14])
        wr_after = _mover_winrate(b_wr_after, mover)
        sc_after = _mover_score_lead(b_sc_after, mover)
        wrong_moves.append(
            {
                "x": played_xy[0],
                "y": played_xy[1],
                "gtp": mv["gtp"],
                "winrate": round(wr_after * 100.0, 1),
                "scoreLead": round(sc_after, 1),
                "scoreDrop": round(max(0.0, top1_sc - sc_after), 1),
                "pv": ref_pv[:14],
                "note": "实战问题手",
            }
        )

    # 3) Up to 3 tempting alternative bad variations -> Red
    alt_wrong_added = 0
    for info in move_infos[1:]:
        if alt_wrong_added >= 3:
            break
        gtp = (info.get("move") or "").upper()
        xy = gtp_to_xy(gtp, board_size)
        if not xy or xy in seen_coords:
            continue
        wr_m = _mover_winrate(float(info.get("winrate", 0.5)), mover)
        sc_m = _mover_score_lead(float(info.get("scoreLead", 0.0)), mover)
        if top1_wr - wr_m < 0.05 and top1_sc - sc_m < 2.0:
            continue
        seen_coords.add(xy)
        alt_wrong_added += 1
        pv = list(info.get("pv") or [gtp])
        wrong_moves.append(
            {
                "x": xy[0],
                "y": xy[1],
                "gtp": gtp,
                "winrate": round(wr_m * 100.0, 1),
                "scoreLead": round(sc_m, 1),
                "scoreDrop": round(max(0.0, top1_sc - sc_m), 1),
                "pv": pv[:14],
            }
        )

    kind_cn = "妙手" if kind == "brilliant" else "问题手"
    stage = _stage_for_move(move_number, len(game["moves"]), board_size)
    slug = "".join(ch if ch.isalnum() or ch in "_-" else "_" for ch in analysis_id)[:24]

    b_wr_after_root = float(
        (deep_after or deep_before).get("rootInfo", {}).get("winrate", 0.5)
    )
    b_sc_after_root = float(
        (deep_after or deep_before).get("rootInfo", {}).get("scoreLead", 0.0)
    )
    mover_wr_after = _mover_winrate(b_wr_after_root, mover)
    mover_sc_after = _mover_score_lead(b_sc_after_root, mover)
    wr_drop_pct = round(max(0.0, (top1_wr - mover_wr_after) * 100.0), 1)
    sc_loss_pts = round(max(0.0, top1_sc - mover_sc_after), 1)

    puzzle: dict[str, Any] = {
        "id": f"auto_{slug}_m{move_number}",
        "kind": "puzzle",
        "title": f"第 {move_number} 手 · {kind_cn}",
        "objective": "找到最佳下一手",
        "boardSize": board_size,
        "toPlay": mover,
        "stones": stones_before,
        "rightMoves": right_moves,
        "wrongMoves": wrong_moves,
        "moveNumber": move_number,
        "winrateDrop": wr_drop_pct,
        "scoreLoss": sc_loss_pts,
        "scoreLead": round(top1_sc, 1),
        "sourceCategory": category,
        "stage": stage,
        "topic": [],
        "aiHighlight": ["妙手" if kind == "brilliant" else "恶手"],
        "status": "ready",
    }

    return {
        "moveNumber": move_number,
        "kind": kind,
        "puzzle": puzzle,
        "savedPoolId": None,
    }


def extract_winrate_curves(
    pass1: dict[int, dict[str, Any]], total_moves: int
) -> tuple[list[float], list[float]]:
    """Extracts flat per-move Black winrate (0..100) and Black score lead arrays from Pass 1."""
    black_winrates: list[float] = []
    black_score_leads: list[float] = []
    last_wr = 50.0
    last_sc = 0.0
    for t in range(0, total_moves + 1):
        r = pass1.get(t)
        if r and isinstance(r.get("rootInfo"), dict):
            root = r["rootInfo"]
            last_wr = round(float(root.get("winrate", 0.5)) * 100.0, 1)
            last_sc = round(float(root.get("scoreLead", 0.0)), 1)
        black_winrates.append(last_wr)
        black_score_leads.append(last_sc)
    return black_winrates, black_score_leads


def analyze_sgf_game(
    engine: KataGoGpuEngine,
    *,
    analysis_id: str,
    sgf_text: str,
    category: str = "student",
    max_moments: int = 5,
    fast_visits: int = 40,
    deep_visits: int = 400,
) -> dict[str, Any]:
    """Full 2-pass KataGo GPU analysis -> moments + full-game Black winrate & score curves."""
    game = parse_sgf_mainline(sgf_text)
    snapshots = build_board_snapshots(game)
    total_moves = len(game["moves"])

    # Pass 1: fast full-game scan
    t0 = time.monotonic()
    all_turns = list(range(0, total_moves + 1))
    pass1 = engine.query_turns(
        game=game,
        analyze_turns=all_turns,
        max_visits=fast_visits,
        timeout_sec=150.0,
    )
    t1 = time.monotonic()

    black_winrates, black_score_leads = extract_winrate_curves(pass1, total_moves)

    picked = select_key_turns_from_pass1(
        game=game,
        pass1=pass1,
        category=category,
        max_moments=max(1, min(10, max_moments)),
    )
    if not picked:
        print(
            f"[analyze] id={analysis_id} moves={total_moves} pass1={t1 - t0:.1f}s picked=0",
            file=sys.stderr,
            flush=True,
        )
        return {
            "moments": [],
            "blackWinrates": black_winrates,
            "blackScoreLeads": black_score_leads,
        }

    # Pass 2: deep analysis on selected key turns (+ turn+1 for played-move refutation PV)
    deep_turns_set: set[int] = set()
    for t, kind, _ in picked:
        deep_turns_set.add(t)
        if kind == "mistake" and t + 1 <= total_moves:
            deep_turns_set.add(t + 1)

    deep_res = engine.query_turns(
        game=game,
        analyze_turns=sorted(deep_turns_set),
        max_visits=deep_visits,
        timeout_sec=120.0,
    )
    t2 = time.monotonic()
    print(
        f"[analyze] id={analysis_id} moves={total_moves} pass1={t1 - t0:.1f}s "
        f"pass2={t2 - t1:.1f}s picked={len(picked)}",
        file=sys.stderr,
        flush=True,
    )

    moments: list[dict[str, Any]] = []
    for t, kind, _ in picked:
        deep_before = deep_res.get(t)
        if not deep_before:
            continue
        item = build_key_moment_from_deep(
            analysis_id=analysis_id,
            game=game,
            stones_before=snapshots[t],
            turn_index=t,
            kind=kind,
            deep_before=deep_before,
            deep_after=deep_res.get(t + 1),
            category=category,
        )
        if item:
            moments.append(item)

    return {
        "moments": moments,
        "blackWinrates": black_winrates,
        "blackScoreLeads": black_score_leads,
    }

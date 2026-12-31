"""
Lightweight persistent KataGo Eigen-CPU scorer & fast What-If analyzer for Fun with Go Academy.

Keeps a single warm `katago analysis` subprocess running inside the container with
strict select-based read timeouts, JSON error recovery, and thread-safe stderr capture.
"""

from __future__ import annotations

from collections import deque
import json
import os
import select
import subprocess
import threading
import time
import uuid
from typing import Any, Literal

from tsumego_frame import build_tsumego_frame_stones

GTP_COLS = "ABCDEFGHJKLMNOPQRST"
StoneColor = Literal["B", "W"]

HANDICAP_POINTS: dict[int, list[tuple[int, int]]] = {
    9: [(6, 2), (2, 6), (6, 6), (2, 2), (4, 4), (2, 4), (6, 4), (4, 2), (4, 6)],
    13: [(9, 3), (3, 9), (9, 9), (3, 3), (6, 6), (3, 6), (9, 6), (6, 3), (6, 9)],
    19: [
        (15, 3),
        (3, 15),
        (15, 15),
        (3, 3),
        (9, 9),
        (3, 9),
        (15, 9),
        (9, 3),
        (9, 15),
    ],
}


def to_gtp_coord(x: int, y: int, board_size: int) -> str:
    if x < 0 or y < 0 or x >= board_size or y >= board_size:
        return "pass"
    return f"{GTP_COLS[x]}{board_size - y}"


def gtp_to_xy(gtp: str, board_size: int) -> tuple[int, int] | None:
    s = (gtp or "").strip().upper()
    if not s or s == "PASS":
        return None
    col = GTP_COLS.find(s[0])
    if col < 0 or col >= board_size:
        return None
    try:
        row_num = int(s[1:])
    except ValueError:
        return None
    y = board_size - row_num
    if y < 0 or y >= board_size:
        return None
    return (col, y)


def get_handicap_stones(board_size: int, handicap: int) -> list[tuple[int, int]]:
    if handicap < 2:
        return []
    pts = HANDICAP_POINTS.get(board_size)
    if not pts:
        return []
    count = min(handicap, 9)
    if count == 2:
        return [pts[0], pts[1]]
    if count == 3:
        return [pts[0], pts[1], pts[2]]
    if count == 4:
        return [pts[0], pts[1], pts[2], pts[3]]
    if count == 5:
        return [pts[0], pts[1], pts[2], pts[3], pts[4]]
    if count == 6:
        return [pts[0], pts[1], pts[2], pts[3], pts[5], pts[6]]
    if count == 7:
        return [pts[0], pts[1], pts[2], pts[3], pts[5], pts[6], pts[4]]
    if count == 8:
        return [pts[0], pts[1], pts[2], pts[3], pts[5], pts[6], pts[7], pts[8]]
    return pts[:9]


def can_replay_clean_moves(
    moves: list[dict[str, Any]] | None,
    to_play: StoneColor,
    board_size: int,
    handicap: int = 0,
) -> bool:
    """
    Returns True iff `moves` is a clean alternating sequence whose next player
    matches `to_play` (so KataGo won't analyze the wrong side or drop edits).
    """
    if not moves:
        return False
    expected_first = "W" if handicap >= 2 else "B"
    prev_color: str | None = None
    for idx, mv in enumerate(moves):
        color = "W" if mv.get("color") == "W" else "B"
        if idx == 0 and color != expected_first and handicap >= 2:
            return False
        if prev_color is not None and color == prev_color:
            return False
        is_pass = bool(mv.get("isPass") or mv.get("type") == "pass")
        if not is_pass:
            x, y = int(mv.get("x", -1)), int(mv.get("y", -1))
            if x < 0 or y < 0 or x >= board_size or y >= board_size:
                return False
        prev_color = color
    next_after = "W" if prev_color == "B" else "B"
    return next_after == to_play


def deduplicate_initial_stones(
    stones: list[dict[str, Any]], board_size: int
) -> list[list[str]]:
    seen: set[tuple[int, int]] = set()
    out: list[list[str]] = []
    for s in stones:
        x, y = int(s["x"]), int(s["y"])
        if x < 0 or y < 0 or x >= board_size or y >= board_size or (x, y) in seen:
            continue
        seen.add((x, y))
        color = "W" if s.get("color") == "W" else "B"
        out.append([color, to_gtp_coord(x, y, board_size)])
    return out


def extract_dead_stones_from_ownership(
    board: list[list[str | None]],
    ownership: list[list[float]],
    dead_threshold: float = 0.35,
) -> list[str]:
    """Returns dead stone keys ('x,y') grouped strictly by connected same-color stone chains."""
    size = len(board)
    visited = [[False] * size for _ in range(size)]
    dead_keys: list[str] = []

    for y in range(size):
        for x in range(size):
            color = board[y][x]
            if color not in ("B", "W") or visited[y][x]:
                continue

            stack = [(x, y)]
            visited[y][x] = True
            group: list[tuple[int, int]] = []
            while stack:
                cx, cy = stack.pop()
                group.append((cx, cy))
                for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                    nx, ny = cx + dx, cy + dy
                    if 0 <= nx < size and 0 <= ny < size:
                        if not visited[ny][nx] and board[ny][nx] == color:
                            visited[ny][nx] = True
                            stack.append((nx, ny))

            avg_own = sum(ownership[gy][gx] for gx, gy in group) / len(group)
            if (color == "B" and avg_own < -dead_threshold) or (
                color == "W" and avg_own > dead_threshold
            ):
                for gx, gy in group:
                    dead_keys.append(f"{gx},{gy}")

    dead_keys.sort()
    return dead_keys


def reshape_ownership(flat: list[float], board_size: int) -> list[list[float]]:
    expected = board_size * board_size
    if len(flat) != expected:
        raise ValueError(f"Expected {expected} ownership entries, got {len(flat)}")
    return [
        [round(float(flat[y * board_size + x]), 4) for x in range(board_size)]
        for y in range(board_size)
    ]


def encode_ownership_map(flat: list[float] | None, board_size: int) -> str | None:
    if not isinstance(flat, list) or len(flat) != board_size * board_size:
        return None
    chars: list[str] = []
    for raw in flat:
        v = max(-1.0, min(1.0, float(raw)))
        bucket = max(0, min(8, int(round((v + 1.0) * 4.0))))
        chars.append(str(bucket))
    return "".join(chars)


class PersistentKataGoScorer:
    """Thread-safe wrapper around a warm persistent `katago analysis` subprocess."""

    def __init__(self) -> None:
        self.katago_bin = os.environ.get("KATAGO_BIN", "/app/katago")
        self.model_path = os.environ.get("KATAGO_MODEL", "/app/model.txt.gz")
        self.config_path = os.environ.get("KATAGO_CONFIG", "/app/score.cfg")
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[str] | None = None
        self._stderr_lines: deque[str] = deque(maxlen=40)

    def _drain_stderr(self, pipe: Any) -> None:
        try:
            for line in pipe:
                text = line.rstrip()
                if text:
                    self._stderr_lines.append(text)
        except Exception:
            pass

    def _close_unlocked(self) -> None:
        if self._proc is not None:
            try:
                if self._proc.stdin:
                    self._proc.stdin.close()
                self._proc.terminate()
                self._proc.wait(timeout=3)
            except Exception:
                try:
                    self._proc.kill()
                except Exception:
                    pass
            finally:
                self._proc = None

    def ensure_started(self) -> None:
        if self._proc is not None and self._proc.poll() is None:
            return
        self._close_unlocked()
        self._stderr_lines.clear()
        self._proc = subprocess.Popen(
            [
                self.katago_bin,
                "analysis",
                "-config",
                self.config_path,
                "-model",
                self.model_path,
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        t = threading.Thread(
            target=self._drain_stderr, args=(self._proc.stderr,), daemon=True
        )
        t.start()

    def shutdown(self) -> None:
        with self._lock:
            self._close_unlocked()

    def _readline_with_timeout(self, deadline: float) -> str:
        assert self._proc is not None and self._proc.stdout is not None
        if os.name == "posix":
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Timed out waiting for CPU KataGo response.")
            ready, _, _ = select.select([self._proc.stdout], [], [], remaining)
            if not ready:
                raise TimeoutError("Timed out waiting for CPU KataGo response.")
        return self._proc.stdout.readline()

    def _send_query(self, query: dict[str, Any], timeout_sec: float = 20.0) -> dict[str, Any]:
        qid = str(query["id"])
        with self._lock:
            self.ensure_started()
            assert self._proc is not None and self._proc.stdin and self._proc.stdout
            try:
                self._proc.stdin.write(json.dumps(query) + "\n")
                self._proc.stdin.flush()

                deadline = time.monotonic() + timeout_sec
                while True:
                    line = self._readline_with_timeout(deadline)
                    if not line:
                        stderr_tail = " | ".join(list(self._stderr_lines)[-8:])
                        self._close_unlocked()
                        raise RuntimeError(
                            f"KataGo exited unexpectedly. stderr: {stderr_tail}"
                        )
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        parsed = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if parsed.get("id") != qid:
                        continue
                    if parsed.get("isDuringSearch"):
                        continue
                    if "error" in parsed:
                        raise RuntimeError(f"KataGo error: {parsed['error']}")
                    if parsed.get("noResults"):
                        raise RuntimeError("KataGo returned noResults for position.")
                    return parsed
            except TimeoutError:
                self._close_unlocked()
                raise
            except Exception:
                if self._proc is not None and self._proc.poll() is not None:
                    self._close_unlocked()
                raise

    def score_position(
        self,
        *,
        board_size: int,
        board: list[list[str | None]],
        to_play: StoneColor,
        ruleset: Literal["chinese", "japanese"],
        komi: float,
        moves: list[dict[str, Any]] | None = None,
        handicap: int = 0,
        max_visits: int = 24,
    ) -> dict[str, Any]:
        visits = max(8, min(int(max_visits), 80))
        query_id = f"score-{uuid.uuid4().hex[:10]}"

        query: dict[str, Any] = {
            "id": query_id,
            "boardXSize": board_size,
            "boardYSize": board_size,
            "rules": "chinese" if ruleset == "chinese" else "japanese",
            "komi": float(komi),
            "maxVisits": visits,
            "includeOwnership": True,
            "includePolicy": False,
            "overrideSettings": {"reportAnalysisWinratesAs": "BLACK"},
        }

        if can_replay_clean_moves(moves, to_play, board_size, handicap):
            assert moves is not None
            if handicap >= 2:
                query["initialStones"] = [
                    ["B", to_gtp_coord(hx, hy, board_size)]
                    for hx, hy in get_handicap_stones(board_size, handicap)
                ]
            query["moves"] = [
                [
                    "W" if mv.get("color") == "W" else "B",
                    "pass"
                    if (mv.get("isPass") or mv.get("type") == "pass")
                    else to_gtp_coord(int(mv["x"]), int(mv["y"]), board_size),
                ]
                for mv in moves
            ]
        else:
            initial_stones: list[list[str]] = []
            for y in range(board_size):
                for x in range(board_size):
                    c = board[y][x]
                    if c in ("B", "W"):
                        initial_stones.append([c, to_gtp_coord(x, y, board_size)])
            query["initialStones"] = initial_stones
            query["initialPlayer"] = to_play
            query["moves"] = []

        t0 = time.perf_counter()
        resp = self._send_query(query, timeout_sec=22.0)

        flat_ownership = resp.get("ownership")
        if not isinstance(flat_ownership, list):
            raise RuntimeError("KataGo response missing ownership array")

        ownership = reshape_ownership(flat_ownership, board_size)
        dead_stones = extract_dead_stones_from_ownership(board, ownership)
        root_info = resp.get("rootInfo") or {}
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)

        return {
            "deadStones": dead_stones,
            "ownership": ownership,
            "scoreLead": round(float(root_info.get("scoreLead", 0.0)), 2),
            "blackWinrate": round(float(root_info.get("winrate", 0.5)), 4),
            "visits": int(root_info.get("visits", visits)),
            "elapsedMs": elapsed_ms,
            "model": os.path.basename(self.model_path),
        }

    def analyze_position(
        self,
        *,
        board_size: int,
        stones: list[dict[str, Any]],
        to_play: StoneColor,
        ruleset: Literal["chinese", "japanese"],
        komi: float,
        moves: list[dict[str, Any]] | None = None,
        handicap: int = 0,
        max_visits: int = 36,
        focus_box: dict[str, int] | None = None,
        local_depth: int = 12,
        expand_tree: bool = False,
        wrong_refutation_count: int = 3,
        use_tsumego_frame: bool = False,
        wall_color: str = "auto",
    ) -> dict[str, Any]:
        """Fast (~1-2s, free-tier CPU) single-position check with optional local Tsumego box lock & tree expansion."""
        visits = max(12, min(int(max_visits), 120))
        query_id = f"pos-{uuid.uuid4().hex[:10]}"

        query: dict[str, Any] = {
            "id": query_id,
            "boardXSize": board_size,
            "boardYSize": board_size,
            "rules": "chinese" if ruleset == "chinese" else "japanese",
            "komi": float(komi),
            "maxVisits": visits,
            "includeOwnership": True,
            "includePolicy": bool(expand_tree),
            "overrideSettings": {"reportAnalysisWinratesAs": "BLACK"},
        }

        frame_applied = False
        detected_wall: str | None = None
        ko_threat_pts: list[tuple[int, int]] = []
        if can_replay_clean_moves(moves, to_play, board_size, handicap):
            assert moves is not None
            if handicap >= 2:
                query["initialStones"] = [
                    ["B", to_gtp_coord(hx, hy, board_size)]
                    for hx, hy in get_handicap_stones(board_size, handicap)
                ]
            query["moves"] = [
                [
                    "W" if mv.get("color") == "W" else "B",
                    "pass"
                    if (mv.get("isPass") or mv.get("type") == "pass")
                    else to_gtp_coord(int(mv["x"]), int(mv["y"]), board_size),
                ]
                for mv in moves
            ]
        else:
            effective_stones = stones
            if use_tsumego_frame and board_size >= 13:
                wall_override = wall_color if wall_color in ("B", "W") else "auto"
                effective_stones, detected_wall, frame_applied, ko_threat_pts = build_tsumego_frame_stones(
                    stones,
                    board_size,
                    to_play,
                    focus_box=focus_box,
                    wall_color_override=wall_override,
                )
            query["initialStones"] = deduplicate_initial_stones(effective_stones, board_size)
            query["initialPlayer"] = to_play
            query["moves"] = []

        ko_gtps = [to_gtp_coord(kx, ky, board_size) for kx, ky in ko_threat_pts]
        ko_gtp_set = set(ko_gtps)

        def _trim_ko_pv(pv_seq: list[str], max_len: int) -> list[str]:
            trimmed: list[str] = []
            for mv in pv_seq:
                u = (mv or "").upper()
                if not u or u in ko_gtp_set:
                    break
                trimmed.append(u)
                if len(trimmed) >= max_len:
                    break
            return trimmed

        local_restricted = False
        local_bounds: tuple[int, int, int, int] | None = None
        outside_gtps: list[str] = []
        depth = max(1, min(30, int(local_depth)))
        if focus_box is not None:
            min_x = max(0, min(board_size - 1, int(focus_box.get("minX", 0))))
            max_x = max(min_x, min(board_size - 1, int(focus_box.get("maxX", board_size - 1))))
            min_y = max(0, min(board_size - 1, int(focus_box.get("minY", 0))))
            max_y = max(min_y, min(board_size - 1, int(focus_box.get("maxY", board_size - 1))))
            local_bounds = (min_x, max_x, min_y, max_y)
            outside_gtps = [
                to_gtp_coord(x, y, board_size)
                for y in range(board_size)
                for x in range(board_size)
                if not (min_x <= x <= max_x and min_y <= y <= max_y)
                and to_gtp_coord(x, y, board_size) not in ko_gtp_set
            ]
            if outside_gtps and len(outside_gtps) < board_size * board_size:
                query["avoidMoves"] = [
                    {"player": "B", "moves": outside_gtps, "untilDepth": depth},
                    {"player": "W", "moves": outside_gtps, "untilDepth": depth},
                    {"player": to_play, "moves": ["pass"] + ko_gtps, "untilDepth": 1},
                ]
                query["overrideSettings"]["ignorePreRootHistory"] = True
                query["overrideSettings"]["dynamicScoreUtilityFactor"] = 0.5
                query["overrideSettings"]["staticScoreUtilityFactor"] = 0.5
                query["overrideSettings"]["wideRootNoise"] = 0.02
                local_restricted = True

        t0 = time.perf_counter()

        # Dynamic Komi auto-calibration to 0.0 pts (~50% winrate) to avoid 96% variance bias
        if local_restricted and not query.get("moves"):
            probe_q = dict(query)
            probe_q["id"] = f"pos-cal-{uuid.uuid4().hex[:8]}"
            probe_q["maxVisits"] = 12
            probe_q["includeOwnership"] = False
            probe_q["includePolicy"] = False
            try:
                probe_resp = self._send_query(probe_q, timeout_sec=10.0)
                probe_sc = float((probe_resp.get("rootInfo") or {}).get("scoreLead", 0.0))
                calibrated = round((float(query["komi"]) + probe_sc) * 2.0) / 2.0
                query["komi"] = max(-140.0, min(140.0, calibrated))
            except Exception:
                pass

        resp = self._send_query(query, timeout_sec=22.0)

        root_info = resp.get("rootInfo") or {}
        black_wr = round(float(root_info.get("winrate", 0.5)) * 100.0, 1)
        black_sc = round(float(root_info.get("scoreLead", 0.0)), 1)

        raw_candidates: list[dict[str, Any]] = []
        seen_gtps: set[str] = set()
        limit_infos = 10 if expand_tree else 4
        for info in (resp.get("moveInfos") or [])[:limit_infos]:
            gtp = (info.get("move") or "").upper()
            xy = gtp_to_xy(gtp, board_size)
            if not xy or gtp in seen_gtps or gtp in ko_gtp_set:
                continue
            seen_gtps.add(gtp)
            b_wr = float(info.get("winrate", 0.5))
            b_sc = float(info.get("scoreLead", 0.0))
            wr_m = b_wr if to_play == "B" else (1.0 - b_wr)
            sc_m = b_sc if to_play == "B" else -b_sc
            raw_candidates.append(
                {
                    "gtp": gtp,
                    "x": xy[0],
                    "y": xy[1],
                    "winrate": round(wr_m * 100.0, 1),
                    "scoreLead": round(sc_m, 1),
                    "prior": round(float(info.get("prior", 0.0)), 4),
                    "_rootVisits": int(info.get("visits", 0)),
                    "pv": _trim_ko_pv(list(info.get("pv") or [gtp]), 18) or [gtp],
                }
            )

        def _sort_candidates_tsumego(cands: list[dict[str, Any]]) -> None:
            if not cands:
                return
            max_v = max(int(c.get("_effectiveVisits", c.get("_rootVisits", 0))) for c in cands)
            min_verified = max(8, int(max_v * 0.08))
            cands.sort(
                key=lambda c: (
                    0 if int(c.get("_effectiveVisits", c.get("_rootVisits", 0))) >= min_verified else 1,
                    -round(float(c["scoreLead"]) / 0.3),
                    -float(c["scoreLead"]),
                    -float(c["winrate"]),
                )
            )

        if local_restricted:
            _sort_candidates_tsumego(raw_candidates)

        tree_expanded = False
        if expand_tree and raw_candidates:
            top = raw_candidates[0]
            max_root_v = max(int(c.get("_rootVisits", 0)) for c in raw_candidates)
            min_root_verified = max(8, int(max_root_v * 0.08))
            right_list = [top]
            wrong_pool: list[dict[str, Any]] = []
            for cand in raw_candidates[1:]:
                sc_drop = top["scoreLead"] - cand["scoreLead"]
                is_ver = int(cand.get("_rootVisits", 0)) >= min_root_verified
                if len(right_list) < 2 and is_ver and sc_drop <= 1.0:
                    right_list.append(cand)
                else:
                    wrong_pool.append(cand)

            target_wrong = max(0, min(5, int(wrong_refutation_count)))
            policy = resp.get("policy")
            if isinstance(policy, list) and len(policy) >= board_size * board_size and len(wrong_pool) < target_wrong:
                policy_extras: list[tuple[float, int, int, str]] = []
                for y in range(board_size):
                    for x in range(board_size):
                        if local_bounds is not None:
                            if not (local_bounds[0] <= x <= local_bounds[1] and local_bounds[2] <= y <= local_bounds[3]):
                                continue
                        p_val = float(policy[y * board_size + x])
                        if p_val <= 0.008:
                            continue
                        gtp = to_gtp_coord(x, y, board_size)
                        if gtp in seen_gtps or gtp in ko_gtp_set:
                            continue
                        policy_extras.append((p_val, x, y, gtp))
                policy_extras.sort(key=lambda item: item[0], reverse=True)
                for p_val, x, y, gtp in policy_extras:
                    if len(wrong_pool) >= target_wrong:
                        break
                    seen_gtps.add(gtp)
                    wrong_pool.append(
                        {
                            "gtp": gtp,
                            "x": x,
                            "y": y,
                            "winrate": round(max(0.1, top["winrate"] - 20.0), 1),
                            "scoreLead": round(top["scoreLead"] - 8.0, 1),
                            "prior": round(p_val, 4),
                            "_rootVisits": 0,
                            "pv": [gtp],
                        }
                    )

            wrong_pool.sort(key=lambda c: float(c.get("prior", 0.0)), reverse=True)
            chosen_wrongs = wrong_pool[:target_wrong]
            sub_depth = max(1, depth - 1)
            base_moves = list(query.get("moves") or [])

            def _run_sub(cand_gtp: str, sub_visits: int) -> dict[str, Any] | None:
                sub_q: dict[str, Any] = {
                    "id": f"pos-sub-{uuid.uuid4().hex[:8]}",
                    "boardXSize": board_size,
                    "boardYSize": board_size,
                    "rules": query["rules"],
                    "komi": query["komi"],
                    "maxVisits": sub_visits,
                    "includeOwnership": False,
                    "includePolicy": False,
                    "initialStones": query.get("initialStones", []),
                    "moves": base_moves + [[to_play, cand_gtp]],
                    "overrideSettings": {"reportAnalysisWinratesAs": "BLACK"},
                }
                if "initialPlayer" in query:
                    sub_q["initialPlayer"] = query["initialPlayer"]
                if local_restricted and outside_gtps:
                    sub_q["avoidMoves"] = [
                        {"player": "B", "moves": outside_gtps, "untilDepth": sub_depth},
                        {"player": "W", "moves": outside_gtps, "untilDepth": sub_depth},
                    ]
                    sub_q["overrideSettings"]["ignorePreRootHistory"] = True
                    sub_q["overrideSettings"]["dynamicScoreUtilityFactor"] = 0.5
                    sub_q["overrideSettings"]["staticScoreUtilityFactor"] = 0.5
                try:
                    return self._send_query(sub_q, timeout_sec=14.0)
                except Exception:
                    return None

            # 1) Dual defense after top right move
            sub_right = _run_sub(top["gtp"], max(48, visits // 2))
            if sub_right and sub_right.get("moveInfos"):
                r_infos = sub_right["moveInfos"]
                sub_r_root = sub_right.get("rootInfo") or {}
                sub_r_visits = int(sub_r_root.get("visits", 0))
                root_top_visits = int(top.get("_rootVisits", 0))
                top["_effectiveVisits"] = max(root_top_visits, sub_r_visits)
                opp1 = r_infos[0]
                opp1_pv = _trim_ko_pv([top["gtp"]] + list(opp1.get("pv") or [opp1.get("move", "")]), 18)
                if opp1_pv and (sub_r_visits >= root_top_visits or len(opp1_pv) > len(top.get("pv") or [])):
                    top["pv"] = opp1_pv
                if sub_r_visits >= root_top_visits:
                    b_wr = float(sub_r_root.get("winrate", 0.5))
                    b_sc = float(sub_r_root.get("scoreLead", 0.0))
                    top["winrate"] = round((b_wr if to_play == "B" else (1.0 - b_wr)) * 100.0, 1)
                    top["scoreLead"] = round((b_sc if to_play == "B" else -b_sc), 1)
                if len(r_infos) >= 2:
                    opp2 = r_infos[1]
                    if int(opp2.get("visits", 0)) >= 8 or abs(float(opp1.get("scoreLead", 0.0)) - float(opp2.get("scoreLead", 0.0))) <= 4.0:
                        opp2_pv = _trim_ko_pv([top["gtp"]] + list(opp2.get("pv") or [opp2.get("move", "")]), 18)
                        if len(opp2_pv) >= 2:
                            top["extraPvs"] = [opp2_pv]
                tree_expanded = True

            # 2) Deep refutations after tempting wrong moves
            for w_cand in chosen_wrongs:
                sub_w = _run_sub(w_cand["gtp"], 40)
                if sub_w and sub_w.get("moveInfos"):
                    ref_info = sub_w["moveInfos"][0]
                    sub_root = sub_w.get("rootInfo") or {}
                    sub_w_visits = int(sub_root.get("visits", 0))
                    root_w_visits = int(w_cand.get("_rootVisits", 0))
                    w_cand["_effectiveVisits"] = max(root_w_visits, sub_w_visits)
                    ref_pv = _trim_ko_pv([w_cand["gtp"]] + list(ref_info.get("pv") or [ref_info.get("move", "")]), 16)
                    if ref_pv and (sub_w_visits >= root_w_visits or len(ref_pv) > len(w_cand.get("pv") or [])):
                        w_cand["pv"] = ref_pv
                    if sub_w_visits >= root_w_visits:
                        b_wr = float(sub_root.get("winrate", 0.5))
                        b_sc = float(sub_root.get("scoreLead", 0.0))
                        w_cand["winrate"] = round((b_wr if to_play == "B" else (1.0 - b_wr)) * 100.0, 1)
                        w_cand["scoreLead"] = round((b_sc if to_play == "B" else -b_sc), 1)
                    w_cand["deepRefuted"] = True
                    tree_expanded = True

            best_moves = right_list + chosen_wrongs
            _sort_candidates_tsumego(best_moves)
        else:
            best_moves = raw_candidates[:4]

        for bm in best_moves:
            eff_v = int(bm.pop("_effectiveVisits", bm.get("_rootVisits", 0)))
            bm.pop("_rootVisits", None)
            bm["visits"] = eff_v

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        return {
            "blackWinrate": black_wr,
            "blackScoreLead": black_sc,
            "toPlay": to_play,
            "bestMoves": best_moves,
            "ownershipMap": encode_ownership_map(resp.get("ownership"), board_size),
            "visits": int(root_info.get("visits", visits)),
            "elapsedMs": elapsed_ms,
            "engine": "cpu",
            "localRestricted": local_restricted,
            "treeExpanded": tree_expanded,
            "tsumegoFrameApplied": frame_applied,
            "wallColor": detected_wall,
        }

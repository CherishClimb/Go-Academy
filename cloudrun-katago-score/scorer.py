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
    ) -> dict[str, Any]:
        """Fast (~1-2s, free-tier CPU) single-position check with optional local Tsumego box lock."""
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
            query["initialStones"] = deduplicate_initial_stones(stones, board_size)
            query["initialPlayer"] = to_play
            query["moves"] = []

        local_restricted = False
        if focus_box is not None:
            min_x = max(0, min(board_size - 1, int(focus_box.get("minX", 0))))
            max_x = max(min_x, min(board_size - 1, int(focus_box.get("maxX", board_size - 1))))
            min_y = max(0, min(board_size - 1, int(focus_box.get("minY", 0))))
            max_y = max(min_y, min(board_size - 1, int(focus_box.get("maxY", board_size - 1))))
            outside_gtps = [
                to_gtp_coord(x, y, board_size)
                for y in range(board_size)
                for x in range(board_size)
                if not (min_x <= x <= max_x and min_y <= y <= max_y)
            ]
            if outside_gtps and len(outside_gtps) < board_size * board_size:
                depth = max(1, min(20, int(local_depth)))
                query["avoidMoves"] = [
                    {"player": "B", "moves": outside_gtps, "untilDepth": depth},
                    {"player": "W", "moves": outside_gtps, "untilDepth": depth},
                    {"player": to_play, "moves": ["pass"], "untilDepth": 1},
                ]
                query["overrideSettings"]["ignorePreRootHistory"] = True
                local_restricted = True

        t0 = time.perf_counter()
        resp = self._send_query(query, timeout_sec=22.0)

        root_info = resp.get("rootInfo") or {}
        black_wr = round(float(root_info.get("winrate", 0.5)) * 100.0, 1)
        black_sc = round(float(root_info.get("scoreLead", 0.0)), 1)

        best_moves: list[dict[str, Any]] = []
        for info in (resp.get("moveInfos") or [])[:4]:
            gtp = (info.get("move") or "").upper()
            xy = gtp_to_xy(gtp, board_size)
            if not xy:
                continue
            b_wr = float(info.get("winrate", 0.5))
            b_sc = float(info.get("scoreLead", 0.0))
            wr_m = b_wr if to_play == "B" else (1.0 - b_wr)
            sc_m = b_sc if to_play == "B" else -b_sc
            best_moves.append(
                {
                    "gtp": gtp,
                    "x": xy[0],
                    "y": xy[1],
                    "winrate": round(wr_m * 100.0, 1),
                    "scoreLead": round(sc_m, 1),
                    "pv": list(info.get("pv") or [gtp])[:10],
                }
            )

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
        }

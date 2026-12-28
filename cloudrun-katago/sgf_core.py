"""Self-contained FF4 SGF parser & exact Go capture board simulator for Cloud Run KataGo."""

from __future__ import annotations

import re
from typing import Any

GTP_COLS = "ABCDEFGHJKLMNOPQRST"


def xy_to_gtp(x: int, y: int, board_size: int) -> str:
    return f"{GTP_COLS[x]}{board_size - y}"


def gtp_to_xy(gtp: str, board_size: int) -> tuple[int, int] | None:
    s = (gtp or "").strip().upper()
    if not s or s == "PASS":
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


def _sgf_coord_to_xy(coord: str, board_size: int) -> tuple[int, int] | None:
    c = coord.strip()
    if len(c) != 2:
        return None
    if board_size == 19 and c.lower() == "tt":
        return None
    x = ord(c[0]) - ord("a")
    y = ord(c[1]) - ord("a")
    if 0 <= x < board_size and 0 <= y < board_size:
        return (x, y)
    return None


def normalize_komi(raw_komi: float, rules: str, handicap: int) -> float:
    """
    Normalizes SGF komi values (including Fox Weiqi / 野狐 KM[375], KM[650], KM[3.75])
    into KataGo-valid half-integer komi in [-150, 150].
    """
    val = float(raw_komi)
    # Fox Weiqi / Yike integer-hundredths format: 375 = 3.75 zi = 7.5 pts; 650 = 6.5 pts; 750 = 7.5 pts
    if val >= 100:
        if abs(val - 375.0) < 0.5:
            val = 7.5
        elif abs(val - 275.0) < 0.5:
            val = 5.5
        elif abs(val - 325.0) < 0.5:
            val = 6.5
        else:
            val = val / 100.0
    # Chinese zi (子) notation like 3.75 or 2.75 (half-stone = 2 points)
    if abs(val - 3.75) < 0.01:
        val = 7.5
    elif abs(val - 2.75) < 0.01:
        val = 5.5
    elif abs(val - 3.25) < 0.01:
        val = 6.5

    # Clamp to KataGo's allowed range [-150, 150] and round to nearest 0.5
    if val < -150.0 or val > 150.0:
        val = 0.5 if handicap >= 2 else (6.5 if rules == "japanese" else 7.5)
    return round(val * 2.0) / 2.0


def _parse_mainline_nodes(sgf: str) -> list[dict[str, list[str]]]:
    """Extracts the first (mainline) sequence of SGF property maps cleanly."""
    nodes: list[dict[str, list[str]]] = []
    n = len(sgf)
    i = 0
    depth = 0
    entered_main = False

    while i < n:
        ch = sgf[i]
        if ch == "(":
            depth += 1
            if not entered_main:
                entered_main = True
            elif depth > 1:
                # Only follow the first child branch; skip sibling variations at same depth
                if len(nodes) > 0:
                    # Descend into first variation only if we haven't exited it yet
                    pass
            i += 1
            continue
        if ch == ")":
            depth -= 1
            i += 1
            if entered_main and depth == 0:
                break
            # Stop after finishing the first branch once we've collected mainline moves
            if entered_main and len(nodes) > 1:
                break
            continue
        if ch == ";":
            i += 1
            props: dict[str, list[str]] = {}
            while i < n:
                while i < n and sgf[i].isspace():
                    i += 1
                if i >= n or sgf[i] in ";()":
                    break
                key_start = i
                while i < n and sgf[i].isalpha():
                    i += 1
                key = sgf[key_start:i].upper()
                if not key:
                    i += 1
                    continue
                vals: list[str] = []
                while i < n:
                    while i < n and sgf[i].isspace():
                        i += 1
                    if i >= n or sgf[i] != "[":
                        break
                    i += 1
                    buf: list[str] = []
                    while i < n:
                        c = sgf[i]
                        if c == "\\" and i + 1 < n:
                            nxt = sgf[i + 1]
                            if nxt in ("\r", "\n"):
                                i += 2
                                continue
                            buf.append(nxt)
                            i += 2
                            continue
                        if c == "]":
                            i += 1
                            break
                        buf.append(c)
                        i += 1
                    vals.append("".join(buf))
                if vals:
                    props.setdefault(key, []).extend(vals)
            nodes.append(props)
            continue
        i += 1

    return nodes


def _collect_group(
    board: list[list[str | None]], x: int, y: int
) -> tuple[list[tuple[int, int]], set[tuple[int, int]]]:
    size = len(board)
    color = board[y][x]
    stack = [(x, y)]
    visited: set[tuple[int, int]] = {(x, y)}
    stones: list[tuple[int, int]] = []
    liberties: set[tuple[int, int]] = set()

    while stack:
        cx, cy = stack.pop()
        stones.append((cx, cy))
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            nx, ny = cx + dx, cy + dy
            if not (0 <= nx < size and 0 <= ny < size):
                continue
            cell = board[ny][nx]
            if cell is None:
                liberties.add((nx, ny))
            elif cell == color and (nx, ny) not in visited:
                visited.add((nx, ny))
                stack.append((nx, ny))
    return stones, liberties


def apply_move_inplace(
    board: list[list[str | None]], color: str, xy: tuple[int, int] | None
) -> None:
    if xy is None:
        return
    x, y = xy
    size = len(board)
    if not (0 <= x < size and 0 <= y < size):
        return
    board[y][x] = color
    opp = opposite(color)

    # Capture adjacent opponent groups with 0 liberties
    for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
        nx, ny = x + dx, y + dy
        if 0 <= nx < size and 0 <= ny < size and board[ny][nx] == opp:
            grp, libs = _collect_group(board, nx, ny)
            if not libs:
                for gx, gy in grp:
                    board[gy][gx] = None

    # Remove own group if suicide
    own_grp, own_libs = _collect_group(board, x, y)
    if not own_libs:
        for gx, gy in own_grp:
            board[gy][gx] = None


def parse_sgf_mainline(sgf_text: str) -> dict[str, Any]:
    """Parses raw SGF text into normalized mainline data for KataGo + board snapshots."""
    nodes = _parse_mainline_nodes(sgf_text)
    if not nodes:
        raise ValueError("Empty or invalid SGF content.")

    root = nodes[0]
    board_size = 19
    if "SZ" in root:
        m = re.match(r"(\d+)", root["SZ"][0].strip())
        if m:
            sz = int(m.group(1))
            if sz in (9, 13, 19):
                board_size = sz

    handicap = 0
    if "HA" in root:
        try:
            handicap = max(0, int(root["HA"][0].strip()))
        except ValueError:
            handicap = 0

    rules = "chinese"
    if "RU" in root:
        ru = root["RU"][0].strip().lower()
        if "japan" in ru or "egf" in ru:
            rules = "japanese"

    komi = 0.5 if handicap >= 2 else (6.5 if rules == "japanese" else 7.5)
    if "KM" in root:
        try:
            komi = normalize_komi(float(root["KM"][0].strip()), rules, handicap)
        except ValueError:
            pass

    initial_stones: list[tuple[str, int, int]] = []
    for prop, col in (("AB", "B"), ("AW", "W")):
        for val in root.get(prop, []):
            xy = _sgf_coord_to_xy(val, board_size)
            if xy:
                initial_stones.append((col, xy[0], xy[1]))

    moves: list[dict[str, Any]] = []
    for node in nodes:
        for col in ("B", "W"):
            if col in node:
                val = node[col][0].strip()
                xy = _sgf_coord_to_xy(val, board_size) if val else None
                moves.append(
                    {
                        "color": col,
                        "x": xy[0] if xy else None,
                        "y": xy[1] if xy else None,
                        "pass": xy is None,
                        "gtp": xy_to_gtp(xy[0], xy[1], board_size) if xy else "pass",
                    }
                )
                break

    if not moves:
        raise ValueError("SGF contains no moves to analyze.")

    return {
        "boardSize": board_size,
        "handicap": handicap,
        "komi": komi,
        "rules": rules,
        "initialStones": initial_stones,
        "moves": moves,
    }


def build_board_snapshots(game: dict[str, Any]) -> list[list[dict[str, Any]]]:
    """
    Returns `snapshots[turn]` = list of `{x, y, color}` stones BEFORE move index `turn`
    (so `snapshots[0]` is initial setup, `snapshots[k]` is position before move #(k+1)).
    """
    size = int(game["boardSize"])
    board: list[list[str | None]] = [[None] * size for _ in range(size)]
    for col, x, y in game["initialStones"]:
        board[y][x] = col

    def dump() -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for yy in range(size):
            row = board[yy]
            for xx in range(size):
                c = row[xx]
                if c is not None:
                    out.append({"x": xx, "y": yy, "color": c})
        return out

    snapshots: list[list[dict[str, Any]]] = [dump()]
    for mv in game["moves"]:
        xy = None if mv["pass"] else (int(mv["x"]), int(mv["y"]))
        apply_move_inplace(board, mv["color"], xy)
        snapshots.append(dump())
    return snapshots

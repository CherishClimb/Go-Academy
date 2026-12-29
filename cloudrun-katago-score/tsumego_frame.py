"""Liberty-safe Tsumego Frame generator for 13x13 and 19x19 local life-and-death problems."""

from __future__ import annotations

from typing import Any, Literal

StoneColor = Literal["B", "W"]


def _opp(color: StoneColor) -> StoneColor:
    return "W" if color == "B" else "B"


def detect_wall_color(
    stones: list[dict[str, Any]],
    board_size: int,
    to_play: StoneColor,
) -> StoneColor:
    """Heuristically detects the outer enclosing wall color (stones facing the open board)."""
    if not stones:
        return _opp(to_play)

    xs = [int(s["x"]) for s in stones]
    ys = [int(s["y"]) for s in stones]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)

    open_left = min_x >= 3
    open_right = max_x <= board_size - 4
    open_top = min_y >= 3
    open_bottom = max_y <= board_size - 4

    scores: dict[StoneColor, float] = {"B": 0.0, "W": 0.0}
    span_x = max(1, max_x - min_x)
    span_y = max(1, max_y - min_y)

    for s in stones:
        c: StoneColor = "W" if s.get("color") == "W" else "B"
        x, y = int(s["x"]), int(s["y"])
        dist_edge = min(x, board_size - 1 - x) + min(y, board_size - 1 - y)
        scores[c] += dist_edge * 0.35

        if open_right and x >= max_x - 1:
            scores[c] += 2.5
        if open_left and x <= min_x + 1:
            scores[c] += 2.5
        if open_bottom and y >= max_y - 1:
            scores[c] += 2.5
        if open_top and y <= min_y + 1:
            scores[c] += 2.5

        if open_right and not open_left:
            scores[c] += (x - min_x) / span_x
        elif open_left and not open_right:
            scores[c] += (max_x - x) / span_x
        if open_bottom and not open_top:
            scores[c] += (y - min_y) / span_y
        elif open_top and not open_bottom:
            scores[c] += (max_y - y) / span_y

    if abs(scores["B"] - scores["W"]) < 0.25:
        b_cnt = sum(1 for s in stones if s.get("color") != "W")
        w_cnt = len(stones) - b_cnt
        if b_cnt != w_cnt:
            return "B" if b_cnt > w_cnt else "W"
        return _opp(to_play)

    return "B" if scores["B"] > scores["W"] else "W"


def build_tsumego_frame_stones(
    stones: list[dict[str, Any]],
    board_size: int,
    to_play: StoneColor,
    focus_box: dict[str, int] | None = None,
    wall_color_override: Literal["auto", "B", "W"] = "auto",
) -> tuple[list[dict[str, Any]], StoneColor, bool]:
    """Returns `(augmented_stones, wall_color, applied)` with 0 liberty changes to original stones."""
    if board_size < 13 or not stones:
        return list(stones), _opp(to_play), False

    occupied: set[tuple[int, int]] = set()
    xs: list[int] = []
    ys: list[int] = []
    for s in stones:
        sx, sy = int(s["x"]), int(s["y"])
        if 0 <= sx < board_size and 0 <= sy < board_size:
            occupied.add((sx, sy))
            xs.append(sx)
            ys.append(sy)

    if not occupied:
        return list(stones), _opp(to_play), False

    p_min_x, p_max_x = min(xs), max(xs)
    p_min_y, p_max_y = min(ys), max(ys)

    prot_min_x = max(0, p_min_x - 1)
    prot_max_x = min(board_size - 1, p_max_x + 1)
    prot_min_y = max(0, p_min_y - 1)
    prot_max_y = min(board_size - 1, p_max_y + 1)

    if prot_min_x <= 2:
        prot_min_x = 0
    if prot_min_y <= 2:
        prot_min_y = 0
    if prot_max_x >= board_size - 3:
        prot_max_x = board_size - 1
    if prot_max_y >= board_size - 3:
        prot_max_y = board_size - 1

    if focus_box is not None:
        prot_min_x = min(prot_min_x, max(0, int(focus_box.get("minX", prot_min_x))))
        prot_max_x = max(prot_max_x, min(board_size - 1, int(focus_box.get("maxX", prot_max_x))))
        prot_min_y = min(prot_min_y, max(0, int(focus_box.get("minY", prot_min_y))))
        prot_max_y = max(prot_max_y, min(board_size - 1, int(focus_box.get("maxY", prot_max_y))))

    orig_adjacent: set[tuple[int, int]] = set()
    for ox, oy in occupied:
        for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            orig_adjacent.add((ox + dx, oy + dy))

    outside_pts: list[tuple[int, int]] = []
    for y in range(board_size):
        for x in range(board_size):
            if prot_min_x <= x <= prot_max_x and prot_min_y <= y <= prot_max_y:
                continue
            if (x, y) in occupied or (x, y) in orig_adjacent:
                continue
            outside_pts.append((x, y))

    if len(outside_pts) < 40:
        return list(stones), _opp(to_play), False

    wall_color: StoneColor = (
        wall_color_override
        if wall_color_override in ("B", "W")
        else detect_wall_color(stones, board_size, to_play)
    )
    far_color: StoneColor = _opp(wall_color)

    def _dist_to_box(px: int, py: int) -> int:
        dx = max(prot_min_x - px, 0, px - prot_max_x)
        dy = max(prot_min_y - py, 0, py - prot_max_y)
        return dx + dy

    scored_pts = [(_dist_to_box(x, y), x, y) for x, y in outside_pts]
    max_d = max(d for d, _, _ in scored_pts)
    if max_d < 4:
        return list(stones), wall_color, False

    dists_sorted = sorted(d for d, _, _ in scored_pts)
    split_d = dists_sorted[len(dists_sorted) // 2]
    split_d = max(2, min(max_d - 1, split_d))

    def _is_eye_hole(px: int, py: int) -> bool:
        return (px % 3 == 1) and (py % 3 == 1)

    frame_stones: list[dict[str, Any]] = []
    for d, x, y in scored_pts:
        if d == split_d:
            continue
        if _is_eye_hole(x, y):
            continue
        color = wall_color if d < split_d else far_color
        frame_stones.append({"x": x, "y": y, "color": color})

    if not frame_stones:
        return list(stones), wall_color, False

    return list(stones) + frame_stones, wall_color, True

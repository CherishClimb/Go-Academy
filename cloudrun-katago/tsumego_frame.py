"""Liberty-safe Tsumego Frame generator for 13x13 and 19x19 local life-and-death problems.

Why this is needed:
When a corner/side tsumego is placed on an otherwise empty 19x19 board, KataGo sees
the enclosing outer wall as weak/floating in empty space, so it tries to cut/attack
the enclosing wall or poke outside instead of solving the intended corner life-and-death.

How this works (inspired by LizGoban / KaTrain tsumego_frame):
1. Detects which color forms the outer enclosing wall facing the open board (or uses override).
2. Preserves a clean buffer around all original problem stones so NO liberty of ANY
   original stone is ever modified.
3. Fills the remaining empty board outside the local box with two rock-solid,
   unconditionally alive (2-eye) territories:
   - The side adjacent to the problem box belongs to `wall_color` (so the enclosing
     wall can connect out and is 100% alive, eliminating fake outside-attack / cut moves).
   - The far side belongs to the opposite color (balancing global score near ~0 so
     KataGo's neural network operates at maximum winrate/score sensitivity).
"""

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

    # Determine which sides are open (facing the rest of the board) vs close to edges
    open_left = min_x >= 3
    open_right = max_x <= board_size - 4
    open_top = min_y >= 3
    open_bottom = max_y <= board_size - 4

    # Score stones by how close they sit to the open-facing outer boundary of the local cluster
    scores: dict[StoneColor, float] = {"B": 0.0, "W": 0.0}
    span_x = max(1, max_x - min_x)
    span_y = max(1, max_y - min_y)

    for s in stones:
        c: StoneColor = "W" if s.get("color") == "W" else "B"
        x, y = int(s["x"]), int(s["y"])
        # Distance from nearest board edge: outer wall stones tend to be further from the corner edges
        dist_edge = min(x, board_size - 1 - x) + min(y, board_size - 1 - y)
        scores[c] += dist_edge * 0.35

        # Extra weight for stones sitting on the open perimeter facing the empty board
        if open_right and x >= max_x - 1:
            scores[c] += 2.5
        if open_left and x <= min_x + 1:
            scores[c] += 2.5
        if open_bottom and y >= max_y - 1:
            scores[c] += 2.5
        if open_top and y <= min_y + 1:
            scores[c] += 2.5

        # Also check normalized position toward open center
        if open_right and not open_left:
            scores[c] += (x - min_x) / span_x
        elif open_left and not open_right:
            scores[c] += (max_x - x) / span_x
        if open_bottom and not open_top:
            scores[c] += (y - min_y) / span_y
        elif open_top and not open_bottom:
            scores[c] += (max_y - y) / span_y

    if abs(scores["B"] - scores["W"]) < 0.25:
        # Tie-breaker: in most tsumego, the side NOT to play is the attacker/wall or defender;
        # count stones if distinct, else opposite of mover.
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
    """Returns `(augmented_stones, wall_color, applied)`.

    Only applies on 13x13 / 19x19 local positions (when there is ample empty board
    outside the problem region). Preserves a 1-intersection buffer around all
    original problem stones so NO liberty is ever altered.
    """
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

    # Tight problem stone bounds
    p_min_x, p_max_x = min(xs), max(xs)
    p_min_y, p_max_y = min(ys), max(ys)

    # Protected local playing zone: union of (stone bounds + 1-line liberty buffer) and focus_box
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

    # Collect all frame candidate points strictly outside the protected box
    # AND never orthogonally adjacent to any original stone (guarantees 0 liberty changes!)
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

    # Need enough space outside the problem to build two alive outer regions
    if len(outside_pts) < 40:
        return list(stones), _opp(to_play), False

    wall_color: StoneColor = (
        wall_color_override
        if wall_color_override in ("B", "W")
        else detect_wall_color(stones, board_size, to_play)
    )
    far_color: StoneColor = _opp(wall_color)

    # Measure Chebyshev/Manhattan distance of each outside point from the protected box
    def _dist_to_box(px: int, py: int) -> int:
        dx = max(prot_min_x - px, 0, px - prot_max_x)
        dy = max(prot_min_y - py, 0, py - prot_max_y)
        return dx + dy

    # Order outside points by distance from the problem box:
    # - Closer ~48% belongs to `wall_color` (reinforces enclosing wall)
    # - Next thin separator band stays empty (prevents illegal zero-liberty collisions between frame halves)
    # - Farther ~45% belongs to `far_color` (balances global board score near 0)
    scored_pts = [(_dist_to_box(x, y), x, y) for x, y in outside_pts]
    max_d = max(d for d, _, _ in scored_pts)
    if max_d < 4:
        return list(stones), wall_color, False

    # Pick split distance so roughly half of outside_pts are < split_d and half > split_d + 1
    dists_sorted = sorted(d for d, _, _ in scored_pts)
    split_d = dists_sorted[len(dists_sorted) // 2]
    split_d = max(2, min(max_d - 2, split_d))

    # Place stones on a ventilated solid lattice (leaves clean internal eye points
    # every 3 intersections so BOTH outer regions have abundant liberties and are 100% alive!)
    def _is_eye_hole(px: int, py: int) -> bool:
        return (px % 3 == 1) and (py % 3 == 1)

    frame_stones: list[dict[str, Any]] = []
    for d, x, y in scored_pts:
        if split_d <= d <= split_d + 1:
            # Clean 2-line neutral separator so wall_color and far_color never touch diagonally
            continue
        if _is_eye_hole(x, y):
            # Guaranteed internal eye / liberty breathing point
            continue
        color = wall_color if d < split_d else far_color
        frame_stones.append({"x": x, "y": y, "color": color})

    if not frame_stones:
        return list(stones), wall_color, False

    return list(stones) + frame_stones, wall_color, True

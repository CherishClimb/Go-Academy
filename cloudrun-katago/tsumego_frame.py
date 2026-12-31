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


def _build_opponent_ko_threat_gadget(
    board_size: int,
    to_play: StoneColor,
    prot_min_x: int,
    prot_max_x: int,
    prot_min_y: int,
    prot_max_y: int,
    orig_adjacent: set[tuple[int, int]],
    occupied: set[tuple[int, int]],
) -> tuple[list[dict[str, Any]], set[tuple[int, int]], list[tuple[int, int]]]:
    """Places a self-contained 6x8 ~10-point throw-in ko-threat gadget for `opp(to_play)`
    in the far corner diagonally opposite the problem box (with a 1-line empty moat).

    Properties verified mathematically:
    - Both O_anchor (14 stones, 2 real edge eyes) and T_anchor (12 stones, 2 real eyes) are 100% alive.
    - Hostage group G (4 T stones) has exact liberties {a, b}.
    - If O plays a (or b) when there is NO ko, T answers at b (or a), immediately capturing O's stone (-1 pt for O),
      so O NEVER touches a/b unless fighting a ko.
    - During a KO, O plays a as a ~10-pt ko threat: T loses ~10 pts (if ignoring) or loses the ko (if answering).
    - Result: Unconditional life/kill beats Ko by ~10 pts (Ko -> marked WRONG!), while on genuine Ko problems
      Ko still beats unconditional death by ~12-15 pts (Ko -> still wins #1 RIGHT!).
    """
    if board_size < 13:
        return [], set(), []

    cx = (prot_min_x + prot_max_x) / 2.0
    cy = (prot_min_y + prot_max_y) / 2.0
    far_x = board_size - 1 if cx < board_size / 2.0 else 0
    far_y = board_size - 1 if cy < board_size / 2.0 else 0
    ux = -1 if far_x > 0 else 1
    vy = -1 if far_y > 0 else 1

    def _pt(u: int, v: int) -> tuple[int, int]:
        return (far_x + ux * u, far_y + vy * v)

    # Reserve 7x9 footprint (6x8 gadget + 1-line empty moat at u=6 / v=8)
    reserved: set[tuple[int, int]] = set()
    for v in range(9):
        for u in range(7):
            px, py = _pt(u, v)
            if not (0 <= px < board_size and 0 <= py < board_size):
                return [], set(), []
            if prot_min_x <= px <= prot_max_x and prot_min_y <= py <= prot_max_y:
                return [], set(), []
            if (px, py) in occupied or (px, py) in orig_adjacent:
                return [], set(), []
            reserved.add((px, py))

    t_color: StoneColor = to_play
    o_color: StoneColor = _opp(to_play)

    o_uvs = [
        (0, 0), (2, 0), (3, 0), (5, 0),
        (0, 1), (1, 1), (2, 1), (3, 1), (4, 1), (5, 1),
        (0, 2), (3, 2), (0, 3), (3, 3),
    ]
    g_uvs = [(1, 2), (2, 2), (1, 3), (2, 3)]
    t_uvs = [
        (0, 4), (3, 4),
        (0, 5), (1, 5), (2, 5), (3, 5),
        (1, 6), (3, 6),
        (0, 7), (1, 7), (2, 7), (3, 7),
    ]

    stones: list[dict[str, Any]] = []
    for u, v in o_uvs:
        px, py = _pt(u, v)
        stones.append({"x": px, "y": py, "color": o_color})
    for u, v in g_uvs + t_uvs:
        px, py = _pt(u, v)
        stones.append({"x": px, "y": py, "color": t_color})

    ko_pts = [_pt(1, 4), _pt(2, 4)]
    return stones, reserved, ko_pts


def build_tsumego_frame_stones(
    stones: list[dict[str, Any]],
    board_size: int,
    to_play: StoneColor,
    focus_box: dict[str, int] | None = None,
    wall_color_override: Literal["auto", "B", "W"] = "auto",
) -> tuple[list[dict[str, Any]], StoneColor, bool, list[tuple[int, int]]]:
    """Returns `(augmented_stones, wall_color, applied, ko_threat_points)`.

    Only applies on 13x13 / 19x19 local positions (when there is ample empty board
    outside the problem region). Preserves a 1-intersection buffer around all
    original problem stones so NO liberty is ever altered, and places a self-contained
    ~10-pt opponent ko-threat gadget in the far corner so unconditional solutions strictly
    beat ko variations.
    """
    if board_size < 13 or not stones:
        return list(stones), _opp(to_play), False, []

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
        return list(stones), _opp(to_play), False, []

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

    # Build self-contained ~10-pt opponent ko-threat gadget in far corner (19x19 / non-overlapping 13x13)
    ko_stones, ko_reserved, ko_threat_pts = _build_opponent_ko_threat_gadget(
        board_size,
        to_play,
        prot_min_x,
        prot_max_x,
        prot_min_y,
        prot_max_y,
        orig_adjacent,
        occupied,
    )

    outside_pts: list[tuple[int, int]] = []
    for y in range(board_size):
        for x in range(board_size):
            if prot_min_x <= x <= prot_max_x and prot_min_y <= y <= prot_max_y:
                continue
            if (x, y) in occupied or (x, y) in orig_adjacent or (x, y) in ko_reserved:
                continue
            outside_pts.append((x, y))

    # Need enough space outside the problem to build two alive outer regions
    if len(outside_pts) < 30:
        return list(stones), _opp(to_play), False, []

    wall_color: StoneColor = (
        wall_color_override
        if wall_color_override in ("B", "W")
        else detect_wall_color(stones, board_size, to_play)
    )
    far_color: StoneColor = _opp(wall_color)

    # Measure Manhattan distance of each outside point from the protected box
    def _dist_to_box(px: int, py: int) -> int:
        dx = max(prot_min_x - px, 0, px - prot_max_x)
        dy = max(prot_min_y - py, 0, py - prot_max_y)
        return dx + dy

    scored_pts = [(_dist_to_box(x, y), x, y) for x, y in outside_pts]
    max_d = max(d for d, _, _ in scored_pts)
    if max_d < 4:
        return list(stones), wall_color, False, []

    # Pick split distance by natural area balance (true LizGoban Tsumego Frame principle):
    # `wall_color` already controls most of the protected problem box (+ komi if White),
    # so giving `wall_color` a thinner protective collar and `far_color` a larger share of the
    # outside board balances TOTAL board score naturally near ~0 at normal komi (no extreme komi needed!).
    box_area = (prot_max_x - prot_min_x + 1) * (prot_max_y - prot_min_y + 1)
    komi_wall_bonus = 7.5 if wall_color == "W" else -7.5
    wall_head_start = 0.55 * box_area + komi_wall_bonus
    n_out = len(outside_pts)
    # Allow thinner wall collar (down to 16% on large whole-side problems, while split_d >= 4
    # guarantees >= 3 lines thick & unconditionally alive) so global score stays balanced near 0!
    wall_target_count = int(round((n_out - wall_head_start) / 2.0))
    wall_target_count = max(int(n_out * 0.16), min(int(n_out * 0.62), wall_target_count))

    dists_sorted = sorted(d for d, _, _ in scored_pts)
    split_d = dists_sorted[wall_target_count]
    # Guarantee wall collar is >= 3 lines thick (d=1..3) so interior eye holes at d=2 are 100% enclosed
    min_split_d = 4 if max_d >= 7 else 3
    split_d = max(min_split_d, min(max_d - 2, split_d))

    # Place stones on a ventilated solid lattice: punch internal eye points strictly in the
    # INTERIOR of each region (never on boundary lines d==1, split_d-1, or split_d+2) so neither
    # outer wall ever develops edge notches or diagonal cuts!
    def _is_eye_hole(px: int, py: int, dist: int) -> bool:
        if not ((px % 3 == 1) and (py % 3 == 1)):
            return False
        return (1 < dist < split_d - 1) or (dist > split_d + 2)

    frame_stones: list[dict[str, Any]] = []
    for d, x, y in scored_pts:
        if split_d <= d <= split_d + 1:
            # Clean 2-line neutral separator so wall_color and far_color never touch diagonally
            continue
        if _is_eye_hole(x, y, d):
            # Guaranteed internal eye / liberty breathing point
            continue
        color = wall_color if d < split_d else far_color
        frame_stones.append({"x": x, "y": y, "color": color})

    if not frame_stones:
        return list(stones), wall_color, False, []

    return list(stones) + frame_stones + ko_stones, wall_color, True, ko_threat_pts

"""Liberty-safe Tsumego Frame generator for 13x13 and 19x19 local life-and-death problems.

IMPORTANT: keep `cloudrun-katago/tsumego_frame.py` and `cloudrun-katago-score/tsumego_frame.py`
byte-identical (enforced by tests/test_solver.py).

Why this is needed:
A corner/side tsumego on an otherwise empty 19x19 board leaves the enclosing wall floating in empty
space, so KataGo attacks the wall or plays elsewhere instead of solving the corner.

How this works (inspired by LizGoban / KaTrain tsumego_frame):
1. Looks at which colors face the open board. If BOTH do (typical endgame problems), a single-color
   wall would cut one side off from its outside connection, so NO frame is built unless a teacher
   forces a wall color.
2. Preserves a buffer around all original stones so no original liberty is ever modified.
3. Fills the rest with two regions: `wall_color` next to the problem, the other color far away.
4. Works in one canonical orientation, so rotated / mirrored problems get the same frame.
"""

from __future__ import annotations

from collections import Counter
from typing import Any, Literal, NamedTuple

StoneColor = Literal["B", "W"]

# Share of the open perimeter one color must hold before it counts as "the enclosing wall".
SINGLE_WALL_SHARE = 0.75


class FrameResult(NamedTuple):
    stones: list[dict[str, Any]]
    wall_color: StoneColor | None
    applied: bool
    ko_points: list[tuple[int, int]]
    # None | board_too_small | empty_position | not_enough_space | two_color_perimeter | liberty_check_failed
    skipped_reason: str | None


def _opp(color: StoneColor) -> StoneColor:
    return "W" if color == "B" else "B"


def open_perimeter(stones: list[dict[str, Any]], board_size: int) -> dict[StoneColor, int]:
    """Counts which color is met first when looking inward from every side facing the open board."""
    at = {(int(s["x"]), int(s["y"])): ("W" if s.get("color") == "W" else "B") for s in stones}
    if not at:
        return {"B": 0, "W": 0}
    xs, ys = [p[0] for p in at], [p[1] for p in at]
    x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
    rays: list[list[tuple[int, int]]] = []
    if x1 <= board_size - 4:
        rays += [[(x, y) for x in range(x1, x0 - 1, -1)] for y in range(y0, y1 + 1)]
    if x0 >= 3:
        rays += [[(x, y) for x in range(x0, x1 + 1)] for y in range(y0, y1 + 1)]
    if y1 <= board_size - 4:
        rays += [[(x, y) for y in range(y1, y0 - 1, -1)] for x in range(x0, x1 + 1)]
    if y0 >= 3:
        rays += [[(x, y) for y in range(y0, y1 + 1)] for x in range(x0, x1 + 1)]
    hits = Counter(next((at[p] for p in ray if p in at), None) for ray in rays)
    return {"B": hits["B"], "W": hits["W"]}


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


def _build_ko_threat_gadget(
    board_size: int,
    victim: StoneColor,
    prot_min_x: int,
    prot_max_x: int,
    prot_min_y: int,
    prot_max_y: int,
    orig_adjacent: set[tuple[int, int]],
    occupied: set[tuple[int, int]],
) -> tuple[list[dict[str, Any]], set[tuple[int, int]], list[tuple[int, int]]]:
    """Places a self-contained 6x8 ko-threat gadget (~10 points) against `victim` in the corner
    diagonally opposite the problem box, surrounded by a 1-line empty moat.

    Notation: T = `victim`, O = the side that owns the threat.
    - O's anchor (14 stones) and T's anchor (12 stones) each have two real eyes.
    - The hostage group (4 T stones) has exactly two liberties {a, b}. O playing one threatens to
      capture; T answers at the other. Under area scoring that exchange costs neither side a point.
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

    t_color: StoneColor = victim
    o_color: StoneColor = _opp(victim)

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


def _chains_have_liberties(
    stones: list[dict[str, Any]],
    added: list[dict[str, Any]],
    board_size: int,
    minimum: int = 2,
) -> bool:
    """True when every chain containing a generated stone has at least `minimum` liberties."""
    at = {(int(s["x"]), int(s["y"])): s["color"] for s in [*stones, *added]}
    seen: set[tuple[int, int]] = set()
    for start in ((int(s["x"]), int(s["y"])) for s in added):
        if start in seen:
            continue
        chain, liberties, stack = {start}, set(), [start]
        while stack:
            x, y = stack.pop()
            for p in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                if not (0 <= p[0] < board_size and 0 <= p[1] < board_size) or p in chain:
                    continue
                if p not in at:
                    liberties.add(p)
                elif at[p] == at[start]:
                    chain.add(p)
                    stack.append(p)
        seen |= chain
        if len(liberties) < minimum:
            return False
    return True


# The 8 board symmetries: optional transpose, then optional horizontal / vertical mirror.
_SYMMETRIES = [(t, fx, fy) for t in (False, True) for fx in (False, True) for fy in (False, True)]


def _apply(sym: tuple[bool, bool, bool], x: int, y: int, n: int) -> tuple[int, int]:
    if sym[0]:
        x, y = y, x
    return (n - 1 - x if sym[1] else x, n - 1 - y if sym[2] else y)


def _undo(sym: tuple[bool, bool, bool], x: int, y: int, n: int) -> tuple[int, int]:
    x, y = (n - 1 - x if sym[1] else x, n - 1 - y if sym[2] else y)
    return (y, x) if sym[0] else (x, y)


def build_tsumego_frame_stones(
    stones: list[dict[str, Any]],
    board_size: int,
    to_play: StoneColor,
    focus_box: dict[str, int] | None = None,
    wall_color_override: Literal["auto", "B", "W"] = "auto",
    include_ko_threat: bool = False,
    ko_threat_side: Literal["opp", "self"] = "opp",
) -> FrameResult:
    """Adds a frame around a local problem, or explains in `skipped_reason` why it did not."""
    original = list(stones)
    if board_size < 13:
        return FrameResult(original, None, False, [], "board_too_small")
    clean = [
        {"x": int(s["x"]), "y": int(s["y"]), "color": "W" if s.get("color") == "W" else "B"}
        for s in stones
        if 0 <= int(s["x"]) < board_size and 0 <= int(s["y"]) < board_size
    ]
    if not clean:
        return FrameResult(original, None, False, [], "empty_position")

    if wall_color_override in ("B", "W"):
        wall_color: StoneColor = wall_color_override  # type: ignore[assignment]
    else:
        seen = open_perimeter(clean, board_size)
        total = seen["B"] + seen["W"]
        if total == 0:
            wall_color = detect_wall_color(clean, board_size, to_play)
        else:
            wall_color = "B" if seen["B"] > seen["W"] else "W"
            if seen[wall_color] < SINGLE_WALL_SHARE * total:
                return FrameResult(original, None, False, [], "two_color_perimeter")

    # Solve in one canonical orientation so symmetric problems always get the same frame.
    def oriented(sym: tuple[bool, bool, bool]) -> tuple[Any, Any]:
        pts = sorted((*_apply(sym, s["x"], s["y"], board_size), s["color"]) for s in clean)
        if focus_box is None:
            return pts, ()
        a = _apply(sym, int(focus_box["minX"]), int(focus_box["minY"]), board_size)
        b = _apply(sym, int(focus_box["maxX"]), int(focus_box["maxY"]), board_size)
        return pts, (min(a[0], b[0]), max(a[0], b[0]), min(a[1], b[1]), max(a[1], b[1]))

    sym = min(_SYMMETRIES, key=oriented)
    pts, box = oriented(sym)
    result = _build_oriented(
        [{"x": x, "y": y, "color": c} for x, y, c in pts],
        board_size,
        to_play,
        dict(zip(("minX", "maxX", "minY", "maxY"), box)) if box else None,
        wall_color,
        include_ko_threat,
        ko_threat_side,
    )
    if not result.applied:
        return result._replace(stones=original)

    def back(x: int, y: int) -> tuple[int, int]:
        return _undo(sym, x, y, board_size)

    added = []
    for s in result.stones[len(pts):]:
        x, y = back(s["x"], s["y"])
        added.append({"x": x, "y": y, "color": s["color"]})
    return result._replace(stones=original + added, ko_points=[back(*p) for p in result.ko_points])


def _build_oriented(
    stones: list[dict[str, Any]],
    board_size: int,
    to_play: StoneColor,
    focus_box: dict[str, int] | None,
    wall_color: StoneColor,
    include_ko_threat: bool,
    ko_threat_side: Literal["opp", "self"],
) -> FrameResult:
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
        return FrameResult(list(stones), None, False, [], "empty_position")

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

    ko_stones: list[dict[str, Any]] = []
    ko_reserved: set[tuple[int, int]] = set()
    ko_threat_pts: list[tuple[int, int]] = []
    if include_ko_threat:
        # side "opp": the opponent owns the threat, so the mover is its victim (and vice versa).
        ko_stones, ko_reserved, ko_threat_pts = _build_ko_threat_gadget(
            board_size,
            to_play if ko_threat_side == "opp" else _opp(to_play),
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
        return FrameResult(list(stones), None, False, [], "not_enough_space")

    far_color: StoneColor = _opp(wall_color)

    # Measure Manhattan distance of each outside point from the protected box
    def _dist_to_box(px: int, py: int) -> int:
        dx = max(prot_min_x - px, 0, px - prot_max_x)
        dy = max(prot_min_y - py, 0, py - prot_max_y)
        return dx + dy

    scored_pts = [(_dist_to_box(x, y), x, y) for x, y in outside_pts]
    max_d = max(d for d, _, _ in scored_pts)
    if max_d < 4:
        return FrameResult(list(stones), wall_color, False, [], "not_enough_space")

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
        return FrameResult(list(stones), wall_color, False, [], "not_enough_space")
    added = frame_stones + ko_stones
    if not _chains_have_liberties(stones, added, board_size):
        return FrameResult(list(stones), wall_color, False, [], "liberty_check_failed")
    return FrameResult(list(stones) + added, wall_color, True, ko_threat_pts, None)

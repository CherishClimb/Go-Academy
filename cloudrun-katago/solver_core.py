"""Shared single-position solver used by BOTH Cloud Run services.

IMPORTANT: `cloudrun-katago/solver_core.py` and `cloudrun-katago-score/solver_core.py` must stay
byte-identical (each service is deployed from its own folder). `tests/test_solver.py` enforces it.

Design rules (see docs/HANDOFF_TSUMEGO_OVERHAUL.md, Phase 1):
- Never emit a number that KataGo did not return.
- Never drop a search-verified candidate.
- (pv, winrate, scoreLead, visits) always come from the SAME search.
- KataGo's native `order` is canonical; a move is promoted over it only on comparable evidence.
"""

from __future__ import annotations

import json
import os
import queue
import signal
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Literal

from tsumego_frame import build_tsumego_frame_stones

GTP_COLS = "ABCDEFGHJKLMNOPQRST"

# Points below the best move at which a verified alternative counts as a real mistake.
MISTAKE_MARGIN = 1.0
MIN_VERIFIED_VISITS = 12
MIN_VERIFIED_SHARE = 0.08
# A move may overtake KataGo's own #1 only with at least this share of its visits.
PROMOTE_VISIT_SHARE = 0.25
# A Stage-2 search counts only if it did at least this share of the visits it was asked for.
MIN_STAGE2_SHARE = 0.5
CANCEL_TIMEOUT_SEC = 2.0
KOMI_LIMIT = 150.0

# ask(queries, timeout_sec) -> {query id: final response}. Unanswered queries are simply missing.
AskFn = Callable[[list[dict[str, Any]], float], dict[str, dict[str, Any]]]


class EngineStalled(Exception):
    """KataGo stopped reading its input. The process must be closed; `answers` came in before."""

    def __init__(self, answers: dict[str, dict[str, Any]] | None = None) -> None:
        super().__init__("KataGo stopped accepting input.")
        self.answers = answers or {}


def send(stdin: Any, messages: list[dict[str, Any]], deadline: float) -> None:
    """Writes to the engine, but never longer than `deadline` (time.monotonic).

    A process that has stopped reading leaves the pipe full, and a plain write would then block
    forever while holding the engine lock. Raises EngineStalled, or OSError if the pipe is closed.
    """
    text = "".join(json.dumps(m) + "\n" for m in messages)
    done: queue.Queue[Exception | None] = queue.Queue()

    def write() -> None:
        try:
            stdin.write(text)
            stdin.flush()
            done.put(None)
        except (OSError, ValueError) as exc:
            done.put(exc)

    threading.Thread(target=write, daemon=True).start()
    try:
        error = done.get(timeout=max(0.0, deadline - time.monotonic()))
    except queue.Empty as exc:
        raise EngineStalled() from exc
    if error is not None:
        raise OSError(str(error)) from error


def stop_process(proc: Any) -> None:
    """Ends the engine within a few seconds, whatever state it is in.

    Killing comes first: a blocked writer holds stdin until then. Engines are started with
    `start_new_session=True`, so on Linux everything they started is killed with them. A process
    that survives elsewhere can still hold the pipe open, and closing stdin would then wait for
    the blocked writer; that is left to a background thread, so the caller is never held up.
    """
    for step in (lambda: _kill_group(proc.pid), proc.kill, lambda: proc.wait(timeout=3)):
        try:
            step()
        except Exception:  # noqa: BLE001 - whatever is wrong, the process is given up anyway
            pass

    def close() -> None:
        try:
            proc.stdin.close()
        except Exception:  # noqa: BLE001
            pass

    threading.Thread(target=close, daemon=True).start()


def _kill_group(pid: int) -> None:
    # Only if the process leads its own group: otherwise this would end the service itself.
    if os.name == "posix" and os.getpgid(pid) == pid:
        os.killpg(pid, signal.SIGKILL)


class LineReader:
    """Reads a child process' stdout on a dedicated thread.

    `select()` on the pipe plus a buffered `readline()` loses lines: one OS read may buffer several
    JSON lines, after which `select()` reports "nothing to read" until the deadline.
    """

    def __init__(self, stream: Iterable[str]) -> None:
        self._lines: queue.Queue[str | None] = queue.Queue()
        self._closed = False
        threading.Thread(target=self._pump, args=(stream,), daemon=True).start()

    def _pump(self, stream: Iterable[str]) -> None:
        try:
            for line in stream:
                self._lines.put(line)
        except (OSError, ValueError):
            pass
        finally:
            self._lines.put(None)

    def readline(self, deadline: float) -> str:
        """Next line, "" at end of stream. Raises TimeoutError after `deadline` (time.monotonic)."""
        if self._closed:
            return ""
        try:
            line = self._lines.get(timeout=max(0.0, deadline - time.monotonic()))
        except queue.Empty as exc:
            raise TimeoutError("Timed out waiting for KataGo response.") from exc
        if line is None:
            self._closed = True
            return ""
        return line


def exchange(
    stdin: Any,
    reader: LineReader,
    prefix: str,
    queries: list[dict[str, Any]],
    timeout_sec: float,
) -> dict[str, dict[str, Any]]:
    """Sends all queries at once and collects their final responses, in whatever order they finish.

    Queries still unanswered at the deadline are cancelled and left out of the result.
    `timeout_sec` covers sending as well. Raises EOFError when KataGo exits and EngineStalled
    when it no longer reads.
    """
    deadline = time.monotonic() + timeout_sec
    pending = {f"{prefix}:{q['id']}": q["id"] for q in queries}
    send(stdin, [{**q, "id": f"{prefix}:{q['id']}"} for q in queries], deadline)
    out: dict[str, dict[str, Any]] = {}
    while pending:
        try:
            line = reader.readline(deadline)
        except TimeoutError:
            stops = [{"id": f"stop:{i}", "action": "terminate", "terminateId": i} for i in pending]
            try:
                send(stdin, stops, time.monotonic() + CANCEL_TIMEOUT_SEC)
            except EngineStalled as exc:
                raise EngineStalled(out) from exc
            break
        if not line:
            raise EOFError("KataGo terminated unexpectedly.")
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            continue
        if parsed.get("isDuringSearch"):
            continue
        if "warning" in parsed and not parsed.keys() & {"rootInfo", "error", "noResults"}:
            continue  # only a remark about the query; its result still follows
        original_id = pending.pop(parsed.get("id"), None)
        if original_id is not None:
            out[original_id] = parsed
    return out


@dataclass(frozen=True)
class SolverLimits:
    """Everything that legitimately differs between the GPU and the CPU service."""

    engine: Literal["gpu", "cpu"]
    min_visits: int
    max_visits: int
    probe_visits: int
    contender_visits: tuple[int, int]  # Stage-2 (floor, ceiling) for moves that may be correct
    wrong_visits: tuple[int, int]  # Stage-2 (floor, ceiling) for refutations
    max_contenders: int
    main_timeout: float
    stage2_timeout: float


GPU_LIMITS = SolverLimits("gpu", 24, 5000, 64, (160, 1500), (120, 800), 4, 45.0, 45.0)
CPU_LIMITS = SolverLimits("cpu", 12, 120, 40, (48, 60), (40, 40), 2, 22.0, 26.0)


def to_gtp(x: int, y: int, board_size: int) -> str:
    return f"{GTP_COLS[x]}{board_size - y}"


def from_gtp(gtp: str, board_size: int) -> tuple[int, int] | None:
    s = (gtp or "").strip().upper()
    if len(s) < 2 or s == "PASS":
        return None
    x = GTP_COLS.find(s[0])
    if not 0 <= x < board_size or not s[1:].isdigit():
        return None
    y = board_size - int(s[1:])
    return (x, y) if 0 <= y < board_size else None


def encode_ownership(flat: Any, board_size: int) -> str | None:
    if not isinstance(flat, list) or len(flat) != board_size * board_size:
        return None
    return "".join(
        str(max(0, min(8, int(round((max(-1.0, min(1.0, float(v))) + 1.0) * 4.0))))) for v in flat
    )


def _scaled(visits: int, divisor: int, bounds: tuple[int, int]) -> int:
    return max(bounds[0], min(bounds[1], visits // divisor))


def _verified_floor(max_visits: int) -> int:
    return max(MIN_VERIFIED_VISITS, int(max_visits * MIN_VERIFIED_SHARE))


def rank_candidates(cands: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Canonical order, also used verbatim by the frontend.

    Verified moves in KataGo's own order, then unverified ones. A verified move overtakes the
    current #1 only if it is better by more than MISTAKE_MARGIN points on comparable visits.
    """
    if not cands:
        return []
    floor = _verified_floor(max(c["visits"] for c in cands))
    for c in cands:
        c["verified"] = c["visits"] >= floor
    by_order = sorted(
        cands,
        key=lambda c: (not c["verified"], c["order"] is None, c["order"] or 0, -c["scoreLead"]),
    )
    top = by_order[0]
    rivals = [
        c
        for c in by_order[1:]
        if c["verified"]
        and c["visits"] >= PROMOTE_VISIT_SHARE * top["visits"]
        and c["scoreLead"] - top["scoreLead"] > MISTAKE_MARGIN
    ]
    if rivals:
        best = max(rivals, key=lambda c: c["scoreLead"])
        by_order.remove(best)
        by_order.insert(0, best)
    return by_order


def solve_position(
    ask: AskFn,
    limits: SolverLimits,
    *,
    board_size: int,
    stones: list[dict[str, Any]],
    to_play: str,
    ruleset: str = "chinese",
    komi: float = 7.5,
    replay: tuple[list[list[str]], list[list[str]]] | None = None,
    max_visits: int = 180,
    focus_box: dict[str, int] | None = None,
    local_depth: int = 12,
    expand_tree: bool = False,
    wrong_refutation_count: int = 3,
    use_tsumego_frame: bool = False,
    wall_color: str = "auto",
    use_dynamic_komi: bool = False,
    include_ko_threat: bool = False,
    ko_threat_side: str = "opp",
    extra_verify_moves: list[str] | None = None,
) -> dict[str, Any]:
    """Solves one position. `replay` = (initial stones, moves) when a clean game record is known."""
    t0 = time.monotonic()
    visits = max(limits.min_visits, min(limits.max_visits, int(max_visits)))
    to_play = "W" if to_play == "W" else "B"

    # ---------------------------------------------------------------- position
    frame_applied, detected_wall, skipped_reason = False, None, None
    ko_points: list[tuple[int, int]] = []
    if replay is not None:
        initial_stones, moves = replay
        initial_player = moves[0][0] if moves else to_play
        if use_tsumego_frame:
            skipped_reason = "game_record"
    else:
        placed = stones
        if use_tsumego_frame:
            frame = build_tsumego_frame_stones(
                stones,
                board_size,
                to_play,  # type: ignore[arg-type]
                focus_box=focus_box,
                wall_color_override=wall_color if wall_color in ("B", "W") else "auto",  # type: ignore[arg-type]
                include_ko_threat=include_ko_threat,
                ko_threat_side="self" if ko_threat_side == "self" else "opp",
            )
            placed, frame_applied = frame.stones, frame.applied
            detected_wall, ko_points = frame.wall_color, frame.ko_points
            skipped_reason = frame.skipped_reason
        seen: dict[tuple[int, int], list[str]] = {}
        for s in placed:
            x, y = int(s["x"]), int(s["y"])
            if 0 <= x < board_size and 0 <= y < board_size and (x, y) not in seen:
                seen[(x, y)] = ["W" if s.get("color") == "W" else "B", to_gtp(x, y, board_size)]
        initial_stones, moves, initial_player = list(seen.values()), [], to_play

    ko_gtps = [to_gtp(x, y, board_size) for x, y in ko_points]
    ko_set = set(ko_gtps)

    # ---------------------------------------------------------------- local search region
    depth = max(1, min(30, int(local_depth)))
    outside: list[str] = []
    if focus_box is not None:
        clamp = lambda v: max(0, min(board_size - 1, int(v)))  # noqa: E731
        x0, y0 = clamp(focus_box.get("minX", 0)), clamp(focus_box.get("minY", 0))
        x1 = max(x0, clamp(focus_box.get("maxX", board_size - 1)))
        y1 = max(y0, clamp(focus_box.get("maxY", board_size - 1)))
        outside = [
            g
            for y in range(board_size)
            for x in range(board_size)
            if not (x0 <= x <= x1 and y0 <= y <= y1)
            and (g := to_gtp(x, y, board_size)) not in ko_set
        ]
    outside_set = set(outside)
    restricted = bool(outside)

    def query(qid: str, n_visits: int, q_komi: float, extra: list[list[str]], **more: Any) -> dict[str, Any]:
        q_moves = moves + extra
        q: dict[str, Any] = {
            "id": qid,
            "rules": "japanese" if ruleset == "japanese" else "chinese",
            "komi": q_komi,
            "boardXSize": board_size,
            "boardYSize": board_size,
            "initialPlayer": initial_player,
            "initialStones": initial_stones,
            "moves": q_moves,
            "analyzeTurns": [len(q_moves)],
            "maxVisits": n_visits,
            "includePolicy": False,
            "includeOwnership": False,
            "overrideSettings": {"reportAnalysisWinratesAs": "BLACK"},
            **more,
        }
        if restricted:
            q["overrideSettings"].update(
                ignorePreRootHistory=True,
                dynamicScoreUtilityFactor=0.5,
                staticScoreUtilityFactor=0.5,
            )
            left = max(1, depth - len(extra))
            q["avoidMoves"] = [{"player": p, "moves": outside, "untilDepth": left} for p in ("B", "W")]
            if not extra:
                q["avoidMoves"].append({"player": to_play, "moves": ["pass", *ko_gtps], "untilDepth": 1})
        return q

    def mover_eval(info: dict[str, Any]) -> tuple[float, float]:
        wr, lead = float(info.get("winrate", 0.5)), float(info.get("scoreLead", 0.0))
        if to_play == "W":
            wr, lead = 1.0 - wr, -lead
        return round(wr * 100.0, 1), round(lead, 1)

    def trim_pv(seq: list[str], max_len: int) -> tuple[list[str], bool]:
        out: list[str] = []
        for mv in seq:
            u = (mv or "").upper()
            if u in ko_set:
                return out, True
            if not u or len(out) >= max_len:
                break
            out.append(u)
        return out, False

    # ---------------------------------------------------------------- optional komi probe
    effective_komi, probe_lead = float(komi), None
    if use_dynamic_komi and restricted and replay is None:
        probe = ask([query("probe", limits.probe_visits, effective_komi, [])], 15.0).get("probe")
        if probe and probe.get("rootInfo"):
            probe_lead = round(float(probe["rootInfo"].get("scoreLead", 0.0)), 1)
            shifted = round((effective_komi + probe_lead) * 2.0) / 2.0
            effective_komi = max(-KOMI_LIMIT, min(KOMI_LIMIT, shifted))

    # ---------------------------------------------------------------- Stage 1
    main = query(
        "main",
        visits,
        effective_komi,
        [],
        includePolicy=bool(expand_tree or extra_verify_moves),
        includeOwnership=True,
    )
    if restricted:
        main["overrideSettings"]["wideRootNoise"] = 0.02
    resp = ask([main], limits.main_timeout).get("main")
    if resp is None:
        raise RuntimeError("KataGo position check timed out.")
    if "error" in resp:
        raise RuntimeError(f"KataGo error: {resp['error']}")
    if resp.get("noResults"):
        raise RuntimeError("KataGo returned noResults for position.")
    root = resp.get("rootInfo") or {}

    stage1: list[dict[str, Any]] = []
    known: set[str] = set()
    for native, info in enumerate(resp.get("moveInfos") or []):
        gtp = (info.get("move") or "").upper()
        xy = from_gtp(gtp, board_size)
        if xy is None or gtp in known or gtp in ko_set:
            continue
        known.add(gtp)
        wr, lead = mover_eval(info)
        pv, cut = trim_pv(list(info.get("pv") or [gtp]), 18)
        cand = {
            "gtp": gtp,
            "x": xy[0],
            "y": xy[1],
            "winrate": wr,
            "scoreLead": lead,
            "prior": round(float(info.get("prior", 0.0)), 4),
            "visits": int(info.get("visits", 0)),
            "order": int(info.get("order", native)),
            "pv": pv or [gtp],
        }
        if cut:
            cand["pvTruncatedByKo"] = True
        stage1.append(cand)
    stage1.sort(key=lambda c: c["order"])

    floor = _verified_floor(max((c["visits"] for c in stage1), default=0))
    verified = [c for c in stage1 if c["visits"] >= floor]
    thin = [c for c in stage1 if c["visits"] < floor]
    # Every verified move survives; thinly searched ones only fill up a readable list.
    cands = verified + thin[: max(0, (10 if expand_tree else 4) - len(verified))]

    # ---------------------------------------------------------------- Stage 2
    requested: list[str] = []
    failed_verify: list[str] = []
    occupied = {g for _, g in initial_stones}
    for raw in extra_verify_moves or []:
        gtp = (raw or "").strip().upper()
        if from_gtp(gtp, board_size) is None or (replay is None and gtp in occupied):
            failed_verify.append(gtp)
        elif gtp not in requested:
            requested.append(gtp)

    contender_visits = _scaled(visits, 2, limits.contender_visits)
    wrong_visits = _scaled(visits, 3, limits.wrong_visits)
    by_gtp = {c["gtp"]: c for c in stage1}
    plan: dict[str, int] = {}  # gtp -> Stage-2 visits
    if stage1 and (expand_tree or requested):
        best_lead = max((c["scoreLead"] for c in verified), default=stage1[0]["scoreLead"])
        contenders = [stage1[0]["gtp"]] + [
            c["gtp"]
            for c in sorted(verified, key=lambda c: -c["scoreLead"])
            if c is not stage1[0] and best_lead - c["scoreLead"] <= MISTAKE_MARGIN
        ]
        if not expand_tree:
            contenders = contenders[:1]
        for gtp in contenders[: limits.max_contenders] + requested:
            plan[gtp] = contender_visits
    if expand_tree and stage1:
        wanted = max(0, min(5, int(wrong_refutation_count)))
        tempting = [(c["prior"], c["gtp"]) for c in cands if c["gtp"] not in plan]
        policy = resp.get("policy")
        if isinstance(policy, list) and len(policy) >= board_size * board_size:
            tempting += [
                (float(p), g)
                for i, p in enumerate(policy[: board_size * board_size])
                if p > 0.008
                and (g := to_gtp(i % board_size, i // board_size, board_size)) not in known
                and g not in outside_set
                and g not in ko_set
                and g not in plan
            ]
        for _, gtp in sorted(tempting, key=lambda t: -t[0])[:wanted]:
            plan[gtp] = wrong_visits
    priors = resp.get("policy") if isinstance(resp.get("policy"), list) else None

    stage2_lead: dict[str, float] = {}  # moves with an adequate Stage-2 search -> its result
    if plan:
        subs = {f"sub-{g}": g for g in plan}
        answers = ask(
            [query(qid, plan[g], effective_komi, [[to_play, g]]) for qid, g in subs.items()],
            limits.stage2_timeout,
        )
        for qid, gtp in subs.items():
            sub = answers.get(qid)
            sub_root = (sub or {}).get("rootInfo") or {}
            sub_visits = int(sub_root.get("visits", 0))
            if not sub or sub_visits < max(1, MIN_STAGE2_SHARE * plan[gtp]):
                if gtp in requested:
                    failed_verify.append(gtp)
                continue
            replies = [
                i for i in sub.get("moveInfos") or [] if (i.get("move") or "").upper() not in ko_set
            ]
            all_replies = sub.get("moveInfos") or []
            cand = by_gtp.get(gtp)
            if cand is None:
                xy = from_gtp(gtp, board_size)
                assert xy is not None
                cand = {"gtp": gtp, "x": xy[0], "y": xy[1], "visits": 0, "order": None, "pv": [gtp]}
                if priors is not None:
                    cand["prior"] = round(max(0.0, float(priors[xy[1] * board_size + xy[0]])), 4)
                by_gtp[gtp] = cand
            if cand not in cands:
                cands.append(cand)
            stage2_lead[gtp] = mover_eval(sub_root)[1]
            # Atomic: evaluation and line are replaced together, and only by a deeper search.
            if sub_visits >= cand["visits"]:
                cand["winrate"], cand["scoreLead"] = mover_eval(sub_root)
                cand["visits"] = sub_visits
                main_pv = list(all_replies[0].get("pv") or []) if all_replies else []
                pv, cut = trim_pv([gtp, *main_pv], 18)
                cand["pv"] = pv or [gtp]
                cand.pop("pvTruncatedByKo", None)
                if cut:
                    cand["pvTruncatedByKo"] = True
            if len(replies) >= 2 and plan[gtp] == contender_visits:
                second = replies[1]
                if int(second.get("visits", 0)) >= _verified_floor(sub_visits):
                    pv2, _ = trim_pv([gtp, *(second.get("pv") or [second.get("move", "")])], 18)
                    if len(pv2) >= 2:
                        cand["extraPvs"] = [pv2]
    for gtp in requested:
        if gtp in stage2_lead:
            by_gtp[gtp]["requested"] = True

    best_moves = rank_candidates(cands)
    if best_moves:
        top = best_moves[0]
        for c in best_moves[1:]:
            if (
                c["verified"]
                and top["verified"]
                and top["scoreLead"] - c["scoreLead"] > MISTAKE_MARGIN
                # The closer look itself must agree, not only the first search.
                and top["scoreLead"] - stage2_lead.get(c["gtp"], top["scoreLead"]) > MISTAKE_MARGIN
            ):
                c["deepRefuted"] = True

    return {
        "blackWinrate": round(float(root.get("winrate", 0.5)) * 100.0, 1),
        "blackScoreLead": round(float(root.get("scoreLead", 0.0)), 1),
        "toPlay": to_play,
        "bestMoves": best_moves,
        "ownershipMap": encode_ownership(resp.get("ownership"), board_size),
        "visits": int(root.get("visits", visits)),
        "elapsedMs": round((time.monotonic() - t0) * 1000.0, 1),
        "engine": limits.engine,
        "ruleset": "japanese" if ruleset == "japanese" else "chinese",
        "effectiveKomi": effective_komi,
        "probeScoreLead": probe_lead,
        "localRestricted": restricted,
        "treeExpanded": expand_tree and bool(stage2_lead),
        "tsumegoFrameApplied": frame_applied,
        "wallColor": detected_wall,
        "frameSkippedReason": skipped_reason,
        "koThreatApplied": bool(ko_points),
        "failedVerifyMoves": failed_verify,
    }

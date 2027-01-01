"""Tests for the shared single-position solver (GPU + CPU services).

Run:  python -m pytest cloudrun-katago/tests/
No KataGo binary needed: searches are answered by a scripted fake engine.
"""

from __future__ import annotations

import ast
import inspect
import json
import os
import sys
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
GPU_DIR, CPU_DIR = ROOT / "cloudrun-katago", ROOT / "cloudrun-katago-score"
sys.path[:0] = [str(GPU_DIR), str(CPU_DIR)]

import analyzer  # noqa: E402
import scorer  # noqa: E402
import solver_core  # noqa: E402
from solver_core import CPU_LIMITS, GPU_LIMITS, LineReader, exchange, solve_position  # noqa: E402
from tsumego_frame import build_tsumego_frame_stones, open_perimeter  # noqa: E402

N = 19
BOX = {"minX": 10, "maxX": 18, "minY": 0, "maxY": 9}


def stones(black: list[tuple[int, int]], white: list[tuple[int, int]]) -> list[dict]:
    return [{"x": x, "y": y, "color": "B"} for x, y in black] + [
        {"x": x, "y": y, "color": "W"} for x, y in white
    ]


# White lives inside a closed black wall in the top right corner.
CORNER = stones(
    [(13, 0), (13, 1), (13, 2), (13, 3), (14, 4), (15, 4), (16, 4), (17, 4), (18, 4)],
    [(15, 1), (15, 2), (16, 2), (17, 2)],
)
# Top side endgame: Black extends to the left, White to the right; both face the open board.
TWO_COLOR = stones(
    [(5, 2), (6, 2), (7, 2), (8, 2), (8, 1), (5, 3)],
    [(9, 1), (9, 2), (10, 2), (11, 2), (12, 2), (12, 3)],
)


class FakeEngine:
    """Answers queries from a script. moves: (gtp, visits, lead, winrate, prior[, pv]) from Black's view."""

    def __init__(self, moves, subs=None, policy=None, silent=(), probe_lead=0.0, sub_visits=None):
        self.sub_visits = sub_visits or {}  # gtp -> visits actually done instead of those asked for
        self.moves, self.subs, self.policy = moves, subs or {}, policy
        self.silent, self.probe_lead = set(silent), probe_lead
        self.queries: list[dict] = []

    def __call__(self, queries, _timeout):
        self.queries += queries
        out = {}
        for q in queries:
            if q["id"] == "probe":
                out["probe"] = {"rootInfo": {"scoreLead": self.probe_lead, "visits": q["maxVisits"]}}
            elif q["id"] == "main":
                infos = []
                for i, m in enumerate(self.moves):
                    gtp, visits, lead, wr, prior = m[:5]
                    infos.append(
                        {"move": gtp, "visits": visits, "scoreLead": lead, "winrate": wr, "prior": prior,
                         "order": i, "pv": m[5] if len(m) > 5 else [gtp]}
                    )
                out["main"] = {
                    "rootInfo": {"winrate": 0.6, "scoreLead": 3.0, "visits": q["maxVisits"]},
                    "moveInfos": infos,
                    "policy": self.policy,
                }
            else:
                gtp = q["moves"][-1][1]
                if gtp in self.silent or gtp not in self.subs:
                    continue
                lead, wr, replies = self.subs[gtp]
                out[q["id"]] = {
                    "rootInfo": {"winrate": wr, "scoreLead": lead,
                                 "visits": self.sub_visits.get(gtp, q["maxVisits"])},
                    "moveInfos": [
                        {"move": pv[0], "visits": v, "scoreLead": lead, "pv": pv} for v, pv in replies
                    ],
                }
        return out


def solve(engine, **kw):
    options = {"board_size": N, "stones": CORNER, "to_play": "B", "max_visits": 1000,
               "focus_box": BOX, "local_depth": 24, "expand_tree": True}
    return solve_position(engine, kw.pop("limits", GPU_LIMITS), **{**options, **kw})


def by_gtp(result):
    return {c["gtp"]: c for c in result["bestMoves"]}


REPLY = [(400, ["T18", "T17"])]


# --------------------------------------------------------------------- pipe reader

BURST = """
import json, sys, time
for line in sys.stdin:
    q = json.loads(line)
    if q.get("action"): continue
    batch.append(q) if "batch" in globals() else globals().update(batch=[q])
    turns = q.get("analyzeTurns") or [0]
    if len(batch) < int(sys.argv[1]): continue
    # All answers leave in ONE write, so they land in one OS read buffer.
    sys.stdout.write("".join(
        json.dumps({"id": b["id"], "turnNumber": t, "rootInfo": {"visits": 1}, "moveInfos": []}) + "\\n"
        for b in batch for t in (b.get("analyzeTurns") or [0])))
    sys.stdout.flush()
    batch.clear()
"""


def spawn(monkeypatch, module, tmp_path, batch: int):
    script = tmp_path / "fake_katago.py"
    script.write_text(BURST, encoding="utf-8")
    real = module.subprocess.Popen
    monkeypatch.setattr(
        module.subprocess, "Popen", lambda _cmd, **kw: real([sys.executable, str(script), str(batch)], **kw)
    )


def test_gpu_engine_reads_every_line_of_a_burst(monkeypatch, tmp_path):
    spawn(monkeypatch, analyzer, tmp_path, batch=6)
    engine = analyzer.KataGoGpuEngine(Path("k"), Path("m"), Path("c"))
    try:
        t0 = time.monotonic()
        got = engine._ask([{"id": f"q{i}", "analyzeTurns": [0]} for i in range(6)], 15.0)
        assert set(got) == {f"q{i}" for i in range(6)}
        assert time.monotonic() - t0 < 10
    finally:
        engine.close()


def test_full_game_analysis_reads_every_turn_of_a_burst(monkeypatch, tmp_path):
    spawn(monkeypatch, analyzer, tmp_path, batch=1)
    engine = analyzer.KataGoGpuEngine(Path("k"), Path("m"), Path("c"))
    game = {"boardSize": 19, "rules": "chinese", "komi": 7.5, "initialStones": [], "moves": []}
    try:
        t0 = time.monotonic()
        got = engine.query_turns(game=game, analyze_turns=list(range(40)), max_visits=5, timeout_sec=15.0)
        assert sorted(got) == list(range(40))
        assert time.monotonic() - t0 < 10
    finally:
        engine.close()


def test_cpu_engine_reads_every_line_of_a_burst(monkeypatch, tmp_path):
    spawn(monkeypatch, scorer, tmp_path, batch=5)
    engine = scorer.PersistentKataGoScorer()
    try:
        got = engine._ask([{"id": f"q{i}", "analyzeTurns": [0]} for i in range(5)], 15.0)
        assert set(got) == {f"q{i}" for i in range(5)}
    finally:
        engine.shutdown()


def test_reader_times_out_and_reports_end_of_stream():
    def slow():
        yield "a\n"
        time.sleep(0.4)
        yield "b\n"

    reader = LineReader(slow())
    assert reader.readline(time.monotonic() + 2) == "a\n"
    with pytest.raises(TimeoutError):
        reader.readline(time.monotonic() + 0.05)
    assert reader.readline(time.monotonic() + 2) == "b\n"
    assert reader.readline(time.monotonic() + 2) == ""
    assert reader.readline(time.monotonic() + 2) == ""


def test_hung_engine_is_restarted(monkeypatch, tmp_path):
    spawn(monkeypatch, analyzer, tmp_path, batch=2)  # one query never fills the batch: no answer
    engine = analyzer.KataGoGpuEngine(Path("k"), Path("m"), Path("c"))
    try:
        assert engine._ask([{"id": "a"}], 0.3) == {}
        assert engine.proc is None
        assert set(engine._ask([{"id": "a"}, {"id": "b"}], 15.0)) == {"a", "b"}
    finally:
        engine.close()


# Answers the given number of queries, then never reads again although its input stays open.
DEAF = """
import json, sys, time
for _ in range(int(sys.argv[1])):
    q = json.loads(sys.stdin.readline())
    print(json.dumps({"id": q["id"], "turnNumber": 0, "rootInfo": {"visits": 1}}), flush=True)
time.sleep(60)
"""
HUGE = "x" * 3_000_000  # far more than any pipe buffer


def spawn_deaf(monkeypatch, module, tmp_path, answers: int):
    """The first process goes deaf, every later one works normally."""
    (tmp_path / "deaf.py").write_text(DEAF, encoding="utf-8")
    (tmp_path / "good.py").write_text(BURST, encoding="utf-8")
    real, started = module.subprocess.Popen, []

    def popen(_cmd, **kw):
        script, arg = ("good.py", 1) if started else ("deaf.py", answers)
        started.append(real([sys.executable, str(tmp_path / script), str(arg)], **kw))
        return started[-1]

    monkeypatch.setattr(module.subprocess, "Popen", popen)
    return started


@pytest.mark.parametrize("service", ["gpu", "cpu"])
def test_engine_that_stops_reading_cannot_block_the_service(monkeypatch, tmp_path, service):
    gpu = service == "gpu"
    started = spawn_deaf(monkeypatch, analyzer if gpu else scorer, tmp_path, answers=0)
    engine = analyzer.KataGoGpuEngine(Path("k"), Path("m"), Path("c")) if gpu else scorer.PersistentKataGoScorer()
    try:
        t0 = time.monotonic()
        assert engine._ask([{"id": "a", "pad": HUGE}], 1.0) == {}
        assert time.monotonic() - t0 < 8
        assert started[0].poll() is not None and not engine._lock.locked()
        assert set(engine._ask([{"id": "b"}], 15.0)) == {"b"}
    finally:
        engine.close() if gpu else engine.shutdown()


def test_full_game_analysis_gives_up_on_an_engine_that_stops_reading(monkeypatch, tmp_path):
    started = spawn_deaf(monkeypatch, analyzer, tmp_path, answers=0)
    engine = analyzer.KataGoGpuEngine(Path("k"), Path("m"), Path("c"))
    game = {"boardSize": 19, "rules": HUGE, "komi": 7.5, "initialStones": [], "moves": []}
    try:
        t0 = time.monotonic()
        with pytest.raises(RuntimeError):
            engine.query_turns(game=game, analyze_turns=[0], max_visits=5, timeout_sec=1.0)
        assert time.monotonic() - t0 < 8
        assert started[0].poll() is not None and not engine._lock.locked()
        game["rules"] = "chinese"
        assert set(engine.query_turns(game=game, analyze_turns=[0], max_visits=5, timeout_sec=15.0)) == {0}
    finally:
        engine.close()


# Starts a child that inherits stdin; neither of them ever reads.
DEAF_FAMILY = """
import subprocess, sys, time
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(6)"], stdin=sys.stdin)
print(child.pid, flush=True)
time.sleep(60)
"""


def test_a_child_that_keeps_the_pipe_open_cannot_hold_up_the_service(monkeypatch, tmp_path):
    (tmp_path / "family.py").write_text(DEAF_FAMILY, encoding="utf-8")
    (tmp_path / "good.py").write_text(BURST, encoding="utf-8")
    real, children = scorer.subprocess.Popen, []

    def popen(_cmd, **kw):
        script = "good.py" if children else "family.py"
        proc = real([sys.executable, str(tmp_path / script), "1"], **kw)
        if not children:
            children.append(int(proc.stdout.readline()))  # both processes are running now
        return proc

    monkeypatch.setattr(scorer.subprocess, "Popen", popen)
    engine = scorer.PersistentKataGoScorer()
    try:
        t0 = time.monotonic()
        assert engine._ask([{"id": "a", "pad": HUGE}], 0.3) == {}
        assert time.monotonic() - t0 < 4.5 and not engine._lock.locked()
        assert set(engine._ask([{"id": "b"}], 15.0)) == {"b"}
        if os.name == "posix":
            deadline = time.monotonic() + 3
            while alive(children[0]) and time.monotonic() < deadline:
                time.sleep(0.05)
            assert not alive(children[0])
    finally:
        engine.shutdown()


def alive(pid: int) -> bool:
    """Linux only. A killed process that nobody has collected yet counts as gone."""
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError:
        return False


def test_answers_survive_when_the_cancel_message_cannot_be_sent(monkeypatch):
    monkeypatch.setattr(solver_core, "CANCEL_TIMEOUT_SEC", 0.2)
    never = threading.Event()

    class BlocksOnCancel:
        def write(self, text):
            if "terminate" in text:
                never.wait(30)

        def flush(self): ...

    def output():
        yield json.dumps({"id": "p:a", "rootInfo": {}}) + "\n"
        never.wait(30)

    t0 = time.monotonic()
    with pytest.raises(solver_core.EngineStalled) as stalled:
        exchange(BlocksOnCancel(), LineReader(output()), "p", [{"id": "a"}, {"id": "b"}], 0.3)
    never.set()
    assert set(stalled.value.answers) == {"a"} and time.monotonic() - t0 < 5


def test_a_warning_is_not_taken_for_the_answer():
    class Sink:
        def write(self, _text): ...
        def flush(self): ...

    lines = [
        {"id": "p:a", "warning": "unused field", "field": "x"},
        {"id": "p:a", "rootInfo": {"visits": 7}},
        {"id": "p:b", "error": "bad", "warning": "x"},
    ]
    reader = LineReader(iter([json.dumps(line) + "\n" for line in lines]))
    got = exchange(Sink(), reader, "p", [{"id": "a"}, {"id": "b"}], 5.0)
    assert got["a"]["rootInfo"]["visits"] == 7 and got["b"]["error"] == "bad"


# --------------------------------------------------------------------- candidates

def test_pass_and_invalid_moves_do_not_use_up_candidate_slots():
    moves = [("pass", 300, 3, 0.6, 0.1), ("A0", 200, 3, 0.6, 0.1)] + [
        (g, 100, 3 - i / 10, 0.6, 0.1) for i, g in enumerate(["P18", "Q18", "S18", "R14"])
    ]
    result = solve(FakeEngine(moves), expand_tree=False)
    assert [c["gtp"] for c in result["bestMoves"]] == ["P18", "Q18", "S18", "R14"]


def test_verified_low_prior_move_is_never_dropped():
    moves = [
        ("P18", 400, 3.2, 0.6, 0.4), ("Q18", 250, 3.1, 0.6, 0.2), ("S18", 200, 3.0, 0.6, 0.01),
        ("R14", 50, -5.0, 0.3, 0.1), ("O17", 40, -5.0, 0.3, 0.09), ("N17", 33, -6.0, 0.3, 0.08),
    ]
    subs = {g: (lead, wr, REPLY) for g, _, lead, wr, _ in moves}
    result = solve(FakeEngine(moves, subs))
    got = by_gtp(result)
    assert set(got) == {m[0] for m in moves}
    assert "deepRefuted" not in got["S18"]
    assert all(got[g].get("deepRefuted") for g in ("R14", "O17", "N17"))


def test_a_plain_whole_board_check_keeps_every_verified_move_too():
    moves = [(g, 100, 3 - i / 10, 0.6, 0.1) for i, g in enumerate(["P18", "Q18", "S18", "R14", "O17"])]
    result = solve(FakeEngine([*moves, ("N17", 2, 9.0, 0.9, 0.1)]), expand_tree=False, focus_box=None)
    assert [c["gtp"] for c in result["bestMoves"]] == ["P18", "Q18", "S18", "R14", "O17"]


@pytest.mark.parametrize("lead,visits,refuted", [(-5.0, 333, True), (-5.0, 20, False), (2.9, 333, False)])
def test_refuted_needs_a_finished_closer_look_that_agrees(lead, visits, refuted):
    # R14 already has 400 visits, so a shallower Stage 2 does not replace its numbers.
    moves = [("S18", 480, 3.0, 0.6, 0.3), ("R14", 400, -4.0, 0.3, 0.2)]
    engine = FakeEngine(moves, {"S18": (3, 0.6, REPLY), "R14": (lead, 0.5, REPLY)}, sub_visits={"R14": visits})
    assert ("deepRefuted" in by_gtp(solve(engine))["R14"]) is refuted


def test_shallow_stage2_never_overwrites_a_deeper_root_line():
    root_pv = ["S18", "T18"]
    longer = ["R18", "Q18", "P18", "O18", "N18"]
    moves = [("S18", 800, 3.0, 0.6, 0.3, root_pv), ("R14", 90, -4.0, 0.3, 0.2)]
    result = solve(FakeEngine(moves, {"S18": (9.9, 0.99, [(450, longer)]), "R14": (-4, 0.3, REPLY)}))
    s18 = by_gtp(result)["S18"]
    assert (s18["pv"], s18["scoreLead"], s18["winrate"], s18["visits"]) == (root_pv, 3.0, 60.0, 800)


def test_deeper_stage2_replaces_line_and_numbers_together():
    moves = [("S18", 450, 3.0, 0.6, 0.3, ["S18", "T18"]), ("R14", 90, -4.0, 0.3, 0.2)]
    result = solve(FakeEngine(moves, {"S18": (2.0, 0.55, [(450, ["R18", "Q18"])]), "R14": (-4, 0.3, REPLY)}))
    s18 = by_gtp(result)["S18"]
    assert (s18["pv"], s18["scoreLead"], s18["winrate"], s18["visits"]) == (["S18", "R18", "Q18"], 2.0, 55.0, 500)


def policy_with(*points):
    policy = [0.0] * (N * N + 1)
    for (x, y), p in points:
        policy[y * N + x] = p
    return policy


def test_policy_moves_never_carry_invented_numbers_after_a_timeout():
    policy = policy_with(((15, 1), 0.3), ((13, 2), 0.2))  # Q18, O17
    result = solve(FakeEngine([("S18", 900, 3.0, 0.6, 0.3)], {"S18": (3, 0.6, REPLY)}, policy, silent=("Q18", "O17")),
                   stones=stones([(16, 2)], [(16, 3)]))
    assert [c["gtp"] for c in result["bestMoves"]] == ["S18"]


def test_policy_moves_are_reported_with_real_numbers_once_searched():
    policy = policy_with(((15, 1), 0.3), ((2, 2), 0.4))  # Q18 inside, C17 outside the local box
    result = solve(FakeEngine([("S18", 900, 3.0, 0.6, 0.3)],
                              {"S18": (3, 0.6, REPLY), "Q18": (-7.0, 0.2, REPLY), "C17": (9, 0.9, REPLY)}, policy),
                   stones=stones([(16, 2)], [(16, 3)]))
    got = by_gtp(result)
    assert set(got) == {"S18", "Q18"}
    assert (got["Q18"]["scoreLead"], got["Q18"]["visits"], got["Q18"]["prior"]) == (-7.0, 333, 0.3)
    assert got["Q18"]["deepRefuted"] is True


def test_promoted_stage2_move_is_first_and_not_refuted():
    moves = [("S18", 480, 3.0, 0.6, 0.3), ("R14", 100, -2.0, 0.4, 0.2)]
    result = solve(FakeEngine(moves, {"S18": (-6.0, 0.2, REPLY), "R14": (4.0, 0.7, REPLY)}))
    first, second = result["bestMoves"]
    assert first["gtp"] == "R14" and "deepRefuted" not in first
    assert second["gtp"] == "S18" and second["deepRefuted"] is True


def test_thin_evidence_does_not_overtake_the_native_first_choice():
    moves = [("S18", 750, 3.0, 0.6, 0.3), ("R14", 81, 5.0, 0.55, 0.2)]
    result = solve(FakeEngine(moves), expand_tree=False)
    assert [c["gtp"] for c in result["bestMoves"]] == ["S18", "R14"]
    assert [c["order"] for c in result["bestMoves"]] == [0, 1]


def test_unverified_moves_are_flagged():
    moves = [("S18", 900, 3.0, 0.6, 0.3), ("R14", 5, 8.0, 0.9, 0.2)]
    result = solve(FakeEngine(moves), expand_tree=False)
    assert [(c["gtp"], c["verified"]) for c in result["bestMoves"]] == [("S18", True), ("R14", False)]


def test_second_defence_needs_enough_visits():
    moves = [("S18", 450, 3.0, 0.6, 0.3)]
    noisy = solve(FakeEngine(moves, {"S18": (3, 0.6, [(480, ["T18"]), (39, ["R18", "Q18"])])}))
    solid = solve(FakeEngine(moves, {"S18": (3, 0.6, [(400, ["T18"]), (40, ["R18", "Q18"])])}))
    assert "extraPvs" not in noisy["bestMoves"][0]
    assert solid["bestMoves"][0]["extraPvs"] == [["S18", "R18", "Q18"]]


def test_every_co_optimal_move_gets_the_same_stage2_check():
    moves = [("S18", 480, 3.0, 0.6, 0.3), ("R14", 300, 2.5, 0.58, 0.2)]
    engine = FakeEngine(moves, {"S18": (3, 0.6, REPLY), "R14": (-20, 0.01, REPLY)})
    got = by_gtp(solve(engine))
    subs = {q["moves"][-1][1]: q["maxVisits"] for q in engine.queries if q["id"].startswith("sub")}
    assert subs == {"S18": 500, "R14": 500}
    assert got["R14"]["scoreLead"] == -20 and got["R14"]["deepRefuted"] is True


def test_white_to_play_sees_values_from_its_own_side():
    result = solve(FakeEngine([("S18", 900, -3.0, 0.4, 0.3)]), to_play="W", expand_tree=False)
    assert (result["bestMoves"][0]["scoreLead"], result["bestMoves"][0]["winrate"]) == (3.0, 60.0)


# --------------------------------------------------------------------- book answer check

def test_requested_book_move_is_searched_as_deeply_as_the_first_choice():
    engine = FakeEngine([("S18", 480, 3.0, 0.6, 0.3)], {"S18": (3, 0.6, REPLY), "T14": (2.8, 0.6, REPLY)})
    result = solve(engine, expand_tree=False, extra_verify_moves=["t14", "Z99", "O19"])
    subs = {q["moves"][-1][1]: q["maxVisits"] for q in engine.queries if q["id"].startswith("sub")}
    assert subs == {"S18": 500, "T14": 500}
    assert by_gtp(result)["T14"]["requested"] is True
    assert result["failedVerifyMoves"] == ["Z99", "O19"]  # off the board / on a stone


def test_unanswered_book_move_is_reported_not_guessed():
    engine = FakeEngine([("S18", 480, 3.0, 0.6, 0.3)], {"S18": (3, 0.6, REPLY)}, silent=("T14",))
    result = solve(engine, expand_tree=False, extra_verify_moves=["T14"])
    assert "T14" not in by_gtp(result) and result["failedVerifyMoves"] == ["T14"]


def test_book_move_with_an_unfinished_search_counts_as_unchecked():
    engine = FakeEngine([("S18", 480, 3.0, 0.6, 0.3)], {"S18": (3, 0.6, REPLY), "T14": (2.8, 0.6, REPLY)},
                        sub_visits={"T14": 60})
    result = solve(engine, expand_tree=False, extra_verify_moves=["T14"])
    assert "T14" not in by_gtp(result) and result["failedVerifyMoves"] == ["T14"]


# --------------------------------------------------------------------- komi & rules

@pytest.mark.parametrize("limits", [GPU_LIMITS, CPU_LIMITS])
def test_komi_stays_fixed_unless_requested(limits):
    engine = FakeEngine([("S18", 60, 3.0, 0.6, 0.3)], probe_lead=22.0)
    result = solve(engine, limits=limits, expand_tree=False, komi=6.5, ruleset="japanese")
    assert [q["id"] for q in engine.queries] == ["main"]
    assert (engine.queries[0]["komi"], engine.queries[0]["rules"]) == (6.5, "japanese")
    assert (result["effectiveKomi"], result["probeScoreLead"], result["ruleset"]) == (6.5, None, "japanese")

    engine = FakeEngine([("S18", 60, 3.0, 0.6, 0.3)], probe_lead=22.0)
    result = solve(engine, limits=limits, expand_tree=False, use_dynamic_komi=True)
    assert engine.queries[0]["id"] == "probe" and engine.queries[0]["maxVisits"] >= 40
    assert engine.queries[1]["komi"] == 29.5
    assert (result["effectiveKomi"], result["probeScoreLead"]) == (29.5, 22.0)


# --------------------------------------------------------------------- frame

def frame_set(result, n=N):
    return {(s["x"], s["y"], s["color"]) for s in result.stones}


@pytest.mark.parametrize("ko", [False, True])
def test_all_rotations_and_mirrors_give_the_same_frame(ko):
    from tsumego_frame import _SYMMETRIES, _apply

    box = {"minX": 10, "maxX": 18, "minY": 0, "maxY": 7}
    base = build_tsumego_frame_stones(CORNER, N, "B", box, include_ko_threat=ko)
    assert base.applied and base.skipped_reason is None
    for sym in _SYMMETRIES:
        turned = [dict(zip("xy", _apply(sym, s["x"], s["y"], N)), color=s["color"]) for s in CORNER]
        a, b = _apply(sym, 10, 0, N), _apply(sym, 18, 7, N)
        tbox = {"minX": min(a[0], b[0]), "maxX": max(a[0], b[0]), "minY": min(a[1], b[1]), "maxY": max(a[1], b[1])}
        got = build_tsumego_frame_stones(turned, N, "B", tbox, include_ko_threat=ko)
        want = {(*_apply(sym, x, y, N), c) for x, y, c in frame_set(base)}
        assert frame_set(got) == want
        assert {_apply(sym, *p, N) for p in base.ko_points} == set(got.ko_points)


def test_two_color_perimeter_skips_the_frame_unless_forced():
    seen = open_perimeter(TWO_COLOR, N)
    assert min(seen.values()) / sum(seen.values()) > 0.25
    auto = build_tsumego_frame_stones(TWO_COLOR, N, "W")
    assert (auto.applied, auto.skipped_reason, auto.stones) == (False, "two_color_perimeter", TWO_COLOR)
    forced = build_tsumego_frame_stones(TWO_COLOR, N, "W", wall_color_override="B")
    assert forced.applied and forced.wall_color == "B"

    engine = FakeEngine([("S18", 60, 3.0, 0.6, 0.3)])
    result = solve(engine, stones=TWO_COLOR, use_tsumego_frame=True, expand_tree=False)
    assert result["frameSkippedReason"] == "two_color_perimeter" and result["tsumegoFrameApplied"] is False
    assert len(engine.queries[0]["initialStones"]) == len(TWO_COLOR)


def test_frame_keeps_original_liberties_and_every_chain_breathes():
    from tsumego_frame import _chains_have_liberties

    for color in ("B", "W"):
        res = build_tsumego_frame_stones(CORNER, N, color, include_ko_threat=True)
        added = res.stones[len(CORNER):]
        original = {(s["x"], s["y"]) for s in CORNER}
        for s in added:
            assert all((s["x"] + dx, s["y"] + dy) not in original for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)))
        assert _chains_have_liberties(CORNER, added, N)
    # A lone stone with a single liberty must be rejected.
    assert not _chains_have_liberties(stones([(1, 0)], []), stones([], [(0, 0)]), N)


def test_failed_liberty_check_falls_back_to_the_plain_position(monkeypatch):
    import tsumego_frame

    monkeypatch.setattr(tsumego_frame, "_chains_have_liberties", lambda *a, **k: False)
    res = tsumego_frame.build_tsumego_frame_stones(CORNER, N, "B")
    assert (res.applied, res.skipped_reason, res.stones) == (False, "liberty_check_failed", CORNER)


def test_ko_threat_is_off_by_default_and_can_belong_to_either_side():
    plain = build_tsumego_frame_stones(CORNER, N, "B")
    assert plain.ko_points == []
    opp = build_tsumego_frame_stones(CORNER, N, "B", include_ko_threat=True)
    own = build_tsumego_frame_stones(CORNER, N, "B", include_ko_threat=True, ko_threat_side="self")
    assert len(opp.ko_points) == len(own.ko_points) == 2 and opp.ko_points == own.ko_points
    at = lambda res: {(s["x"], s["y"]): s["color"] for s in res.stones}  # noqa: E731
    x, y = opp.ko_points[0]
    around = [(x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)]
    assert {at(opp)[p] for p in around if p in at(opp)} == {"B"}  # Black's hostages: White has the threat
    assert {at(own)[p] for p in around if p in at(own)} == {"W"}


def test_line_that_reaches_a_ko_threat_is_marked_as_cut():
    x, y = build_tsumego_frame_stones(CORNER, N, "B", BOX, include_ko_threat=True).ko_points[0]
    ko = f"{'ABCDEFGHJKLMNOPQRST'[x]}{N - y}"
    engine = FakeEngine([("S18", 900, 3.0, 0.6, 0.3, ["S18", ko, "T18"]), (ko, 50, 1.0, 0.5, 0.1)])
    result = solve(engine, expand_tree=False, use_tsumego_frame=True, include_ko_threat=True)
    assert result["koThreatApplied"] is True
    assert [(c["gtp"], c["pv"], c.get("pvTruncatedByKo")) for c in result["bestMoves"]] == [("S18", ["S18"], True)]


# --------------------------------------------------------------------- both services stay in step

@pytest.mark.parametrize("name", ["solver_core.py", "tsumego_frame.py"])
def test_shared_files_are_identical(name):
    read = lambda d: (d / name).read_text(encoding="utf-8")  # noqa: E731
    assert read(GPU_DIR) == read(CPU_DIR)


@pytest.mark.parametrize("folder,function", [(GPU_DIR, "analyze_single_position"), (CPU_DIR, "analyze_position")])
def test_endpoint_only_passes_options_the_solver_knows(folder, function):
    tree = ast.parse((folder / "main.py").read_text(encoding="utf-8"))
    calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call) and getattr(n.func, "attr", "") == function]
    passed = {k.arg for k in calls[0].keywords}
    known = set(inspect.signature(solve_position).parameters)
    assert passed <= known | {"moves", "handicap"}
    assert {"komi", "ruleset", "use_dynamic_komi", "include_ko_threat", "extra_verify_moves"} <= passed


@pytest.mark.parametrize("folder", [GPU_DIR, CPU_DIR])
def test_dockerfile_ships_every_local_module(folder):
    copied = " ".join(l for l in (folder / "Dockerfile").read_text(encoding="utf-8").splitlines() if l.startswith("COPY"))
    local = {p.stem for p in folder.glob("*.py")}
    todo, needed = ["main"], set()
    while todo:
        mod = todo.pop()
        if mod in needed:
            continue
        needed.add(mod)
        for node in ast.walk(ast.parse((folder / f"{mod}.py").read_text(encoding="utf-8"))):
            names = [a.name for a in node.names] if isinstance(node, ast.Import) else (
                [node.module] if isinstance(node, ast.ImportFrom) else [])
            todo += [n for n in names if n in local]
    assert all(f"{m}.py" in copied for m in needed)


def test_same_question_gives_the_same_queries_on_both_services(monkeypatch):
    asked = {}
    for name, engine, method in (
        ("gpu", analyzer.KataGoGpuEngine(Path("k"), Path("m"), Path("c")), "analyze_single_position"),
        ("cpu", scorer.PersistentKataGoScorer(), "analyze_position"),
    ):
        fake = FakeEngine([("S18", 60, 3.0, 0.6, 0.3)])
        monkeypatch.setattr(engine, "_ask", fake)
        getattr(engine, method)(board_size=N, stones=CORNER, to_play="B", max_visits=60, focus_box=BOX,
                                use_tsumego_frame=True)
        asked[name] = [json.dumps(q, sort_keys=True) for q in fake.queries]
    assert asked["gpu"] == asked["cpu"]

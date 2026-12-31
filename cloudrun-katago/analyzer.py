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

from tsumego_frame import build_tsumego_frame_stones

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
        include_ownership: bool = False,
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
                "includeOwnership": include_ownership,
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

                if resp.get("id") != qid:
                    continue
                if "error" in resp:
                    raise RuntimeError(f"KataGo error: {resp['error']}")
                if resp.get("isDuringSearch"):
                    continue
                turn_num = resp.get("turnNumber")
                if isinstance(turn_num, int) and turn_num in expected:
                    results[turn_num] = resp
                elif resp.get("noResults"):
                    break

            return results

    def analyze_single_position(
        self,
        *,
        board_size: int,
        stones: list[dict[str, Any]],
        to_play: str,
        ruleset: str = "chinese",
        komi: float = 7.5,
        moves: list[dict[str, Any]] | None = None,
        handicap: int = 0,
        max_visits: int = 180,
        focus_box: dict[str, int] | None = None,
        local_depth: int = 12,
        expand_tree: bool = False,
        wrong_refutation_count: int = 3,
        use_tsumego_frame: bool = False,
        wall_color: str = "auto",
    ) -> dict[str, Any]:
        """Stateless single-position deep check (0 Firestore writes) for What-If & local Tsumego."""
        visits = max(24, min(5000, int(max_visits)))
        t0 = time.monotonic()

        frame_applied = False
        detected_wall: str | None = None
        ko_threat_pts: list[tuple[int, int]] = []
        effective_stones = stones
        use_moves = _can_replay_clean_moves(moves, to_play, board_size, handicap)
        if not use_moves and use_tsumego_frame and board_size >= 13:
            wall_override = wall_color if wall_color in ("B", "W") else "auto"
            effective_stones, detected_wall, frame_applied, ko_threat_pts = build_tsumego_frame_stones(
                stones,
                board_size,
                "W" if to_play == "W" else "B",
                focus_box=focus_box,
                wall_color_override=wall_override,
            )

        if use_moves:
            assert moves is not None
            initial_stones_gtp = [
                ["B", xy_to_gtp(hx, hy, board_size)]
                for hx, hy in _get_handicap_stones(board_size, handicap)
            ]
            moves_gtp = [
                [
                    "W" if mv.get("color") == "W" else "B",
                    "pass"
                    if (mv.get("isPass") or mv.get("type") == "pass")
                    else xy_to_gtp(int(mv["x"]), int(mv["y"]), board_size),
                ]
                for mv in moves
            ]
            initial_player = moves_gtp[0][0]
        else:
            seen_pts: set[tuple[int, int]] = set()
            initial_stones_gtp = []
            for s in effective_stones:
                sx, sy = int(s["x"]), int(s["y"])
                if sx < 0 or sy < 0 or sx >= board_size or sy >= board_size or (sx, sy) in seen_pts:
                    continue
                seen_pts.add((sx, sy))
                initial_stones_gtp.append(
                    ["W" if s.get("color") == "W" else "B", xy_to_gtp(sx, sy, board_size)]
                )
            moves_gtp = []
            initial_player = to_play

        with self._lock:
            self._ensure_alive()
            assert self.proc and self.proc.stdin and self.proc.stdout

            ko_gtps = [xy_to_gtp(kx, ky, board_size) for kx, ky in ko_threat_pts]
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
                    xy_to_gtp(x, y, board_size)
                    for y in range(board_size)
                    for x in range(board_size)
                    if not (min_x <= x <= max_x and min_y <= y <= max_y)
                    and xy_to_gtp(x, y, board_size) not in ko_gtp_set
                ]
                if outside_gtps and len(outside_gtps) < board_size * board_size:
                    local_restricted = True

            # Dynamic Komi auto-calibration for local tsumego (~15ms on GPU):
            # Prevents winrate saturation at 0.0% / 100.0% when one side has far more stones/wall!
            # Shifts komi so `to_play`'s root sits near +3.0 pts (~68% winrate), maximizing MCTS sharpness.
            effective_komi = float(komi)
            if local_restricted and not use_moves:
                self._qid += 1
                probe_qid = f"pos-cal-{self._qid}"
                probe_req: dict[str, Any] = {
                    "id": probe_qid,
                    "rules": "japanese" if ruleset == "japanese" else "chinese",
                    "komi": effective_komi,
                    "boardXSize": board_size,
                    "boardYSize": board_size,
                    "initialPlayer": initial_player,
                    "initialStones": initial_stones_gtp,
                    "moves": moves_gtp,
                    "analyzeTurns": [len(moves_gtp)],
                    "maxVisits": 16,
                    "includePolicy": False,
                    "includeOwnership": False,
                    "overrideSettings": {
                        "reportAnalysisWinratesAs": "BLACK",
                        "ignorePreRootHistory": True,
                        "dynamicScoreUtilityFactor": 0.5,
                        "staticScoreUtilityFactor": 0.5,
                    },
                    "avoidMoves": [
                        {"player": "B", "moves": outside_gtps, "untilDepth": depth},
                        {"player": "W", "moves": outside_gtps, "untilDepth": depth},
                        {"player": to_play, "moves": ["pass"] + ko_gtps, "untilDepth": 1},
                    ],
                }
                self.proc.stdin.write(json.dumps(probe_req) + "\n")
                self.proc.stdin.flush()
                probe_deadline = time.monotonic() + 15.0
                while True:
                    try:
                        pline = self._readline_with_timeout(probe_deadline)
                    except TimeoutError:
                        break
                    if not pline:
                        break
                    pline = pline.strip()
                    if not pline:
                        continue
                    try:
                        pparsed = json.loads(pline)
                    except json.JSONDecodeError:
                        continue
                    if pparsed.get("id") != probe_qid or pparsed.get("isDuringSearch"):
                        continue
                    if "error" not in pparsed and not pparsed.get("noResults"):
                        probe_sc = float((pparsed.get("rootInfo") or {}).get("scoreLead", 0.0))
                        # Calibrate to 0.0 pts (~50% winrate) across full KataGo komi range (±140):
                        # Large whole-side Guanzipu problems easily have ±60..±90 pt base score,
                        # so clamping at ±45 left them stuck at 100.0% (+35 pts) dead-zone!
                        calibrated = round((effective_komi + probe_sc) * 2.0) / 2.0
                        effective_komi = max(-140.0, min(140.0, calibrated))
                    break

            self._qid += 1
            qid = f"pos-{self._qid}"

            override_settings: dict[str, Any] = {"reportAnalysisWinratesAs": "BLACK"}
            if local_restricted:
                override_settings.update(
                    {
                        "ignorePreRootHistory": True,
                        "dynamicScoreUtilityFactor": 0.5,
                        "staticScoreUtilityFactor": 0.5,
                        "wideRootNoise": 0.02,
                    }
                )

            req: dict[str, Any] = {
                "id": qid,
                "rules": "japanese" if ruleset == "japanese" else "chinese",
                "komi": effective_komi,
                "boardXSize": board_size,
                "boardYSize": board_size,
                "initialPlayer": initial_player,
                "initialStones": initial_stones_gtp,
                "moves": moves_gtp,
                "analyzeTurns": [len(moves_gtp)],
                "maxVisits": visits,
                "includePolicy": bool(expand_tree),
                "includeOwnership": True,
                "overrideSettings": override_settings,
            }
            if local_restricted:
                req["avoidMoves"] = [
                    {"player": "B", "moves": outside_gtps, "untilDepth": depth},
                    {"player": "W", "moves": outside_gtps, "untilDepth": depth},
                    {"player": to_play, "moves": ["pass"] + ko_gtps, "untilDepth": 1},
                ]
            self.proc.stdin.write(json.dumps(req) + "\n")
            self.proc.stdin.flush()

            deadline = time.monotonic() + 45.0
            resp: dict[str, Any] | None = None
            while True:
                try:
                    line = self._readline_with_timeout(deadline)
                except TimeoutError as exc:
                    tail = "\n".join(list(self.stderr_tail)[-15:])
                    self.close()
                    raise RuntimeError(f"KataGo position check timed out.\n{tail}") from exc
                if not line:
                    tail = "\n".join(list(self.stderr_tail)[-15:])
                    self.close()
                    raise RuntimeError(f"KataGo terminated unexpectedly:\n{tail}")
                line = line.strip()
                if not line:
                    continue
                try:
                    parsed = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if parsed.get("id") != qid:
                    continue
                if "error" in parsed:
                    raise RuntimeError(f"KataGo error: {parsed['error']}")
                if parsed.get("isDuringSearch"):
                    continue
                if parsed.get("noResults"):
                    raise RuntimeError("KataGo returned noResults for position.")
                resp = parsed
                break

        assert resp is not None
        root = resp.get("rootInfo") or {}
        black_wr = round(float(root.get("winrate", 0.5)) * 100.0, 1)
        black_sc = round(float(root.get("scoreLead", 0.0)), 1)

        raw_candidates: list[dict[str, Any]] = []
        seen_gtps: set[str] = set()
        limit_infos = 10 if expand_tree else 4
        for info in (resp.get("moveInfos") or [])[:limit_infos]:
            gtp = (info.get("move") or "").upper()
            xy = gtp_to_xy(gtp, board_size)
            if not xy or gtp in seen_gtps or gtp in ko_gtp_set:
                continue
            seen_gtps.add(gtp)
            wr_m = _mover_winrate(float(info.get("winrate", 0.5)), to_play)
            sc_m = _mover_score_lead(float(info.get("scoreLead", 0.0)), to_play)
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
            # CRITICAL: Never let a 1-5 visit MCTS hallucination (e.g. T11 +8.7 at 2 visits)
            # outrank deeply-verified moves (e.g. 400+ visits)! Only moves with sufficient
            # search visits compete in the top scoreLead tier; unverified low-visit moves
            # always sort behind verified moves until Stage-2 deeply verifies them.
            max_v = max(int(c.get("_effectiveVisits", c.get("_rootVisits", 0))) for c in cands)
            min_verified = max(12, int(max_v * 0.08))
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
            min_root_verified = max(12, int(max_root_v * 0.08))
            right_list = [top]
            wrong_pool: list[dict[str, Any]] = []
            for cand in raw_candidates[1:]:
                sc_drop = top["scoreLead"] - cand["scoreLead"]
                is_ver = int(cand.get("_rootVisits", 0)) >= min_root_verified
                if len(right_list) < 2 and is_ver and sc_drop <= 1.0:
                    right_list.append(cand)
                else:
                    wrong_pool.append(cand)

            # Supplement tempting human-intuitive wrong moves from neural policy inside local box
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
                        gtp = xy_to_gtp(x, y, board_size)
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

            # Pick the most tempting wrong moves by human intuition (`prior`)
            wrong_pool.sort(key=lambda c: float(c.get("prior", 0.0)), reverse=True)
            chosen_wrongs = wrong_pool[:target_wrong]

            # Batch follow-up queries on L4 GPU:
            # 1) After top正解 -> capture opponent's top 2 toughest resistances (dual defense tree)
            # 2) After each tempting wrong move -> capture opponent's sharpest 6-10 move refutation!
            # Scale Stage-2 follow-up visits proportionally with root visits so deep 1000v/3000v
            # root lines are NEVER overwritten by a shallow 120v follow-up search!
            right_sub_visits = max(160, min(1500, visits // 2))
            wrong_sub_visits = max(120, min(800, visits // 3))
            followup_specs: list[tuple[str, dict[str, Any], int]] = []
            followup_specs.append(("right", top, right_sub_visits))
            for w_cand in chosen_wrongs:
                followup_specs.append(("wrong", w_cand, wrong_sub_visits))

            followup_resps: dict[str, dict[str, Any]] = {}
            sent_specs: list[tuple[str, str, dict[str, Any]]] = []
            with self._lock:
                self._ensure_alive()
                assert self.proc and self.proc.stdin and self.proc.stdout
                pending_ids: dict[str, tuple[str, dict[str, Any]]] = {}
                sub_depth = max(1, depth - 1)
                for kind, cand, sub_visits in followup_specs:
                    self._qid += 1
                    sub_qid = f"pos-sub-{self._qid}"
                    sent_specs.append((sub_qid, kind, cand))
                    sub_moves = list(moves_gtp) + [[to_play, cand["gtp"]]]
                    sub_req: dict[str, Any] = {
                        "id": sub_qid,
                        "rules": "japanese" if ruleset == "japanese" else "chinese",
                        "komi": effective_komi,
                        "boardXSize": board_size,
                        "boardYSize": board_size,
                        "initialPlayer": initial_player,
                        "initialStones": initial_stones_gtp,
                        "moves": sub_moves,
                        "analyzeTurns": [len(sub_moves)],
                        "maxVisits": sub_visits,
                        "includePolicy": False,
                        "includeOwnership": False,
                        "overrideSettings": (
                            {
                                "reportAnalysisWinratesAs": "BLACK",
                                "ignorePreRootHistory": True,
                                "dynamicScoreUtilityFactor": 0.5,
                                "staticScoreUtilityFactor": 0.5,
                            }
                            if local_restricted
                            else {"reportAnalysisWinratesAs": "BLACK"}
                        ),
                    }
                    if local_restricted and outside_gtps:
                        sub_req["avoidMoves"] = [
                            {"player": "B", "moves": outside_gtps, "untilDepth": sub_depth},
                            {"player": "W", "moves": outside_gtps, "untilDepth": sub_depth},
                        ]
                    self.proc.stdin.write(json.dumps(sub_req) + "\n")
                    pending_ids[sub_qid] = (kind, cand)
                self.proc.stdin.flush()

                sub_deadline = time.monotonic() + 45.0
                while pending_ids:
                    try:
                        line = self._readline_with_timeout(sub_deadline)
                    except TimeoutError:
                        break
                    if not line:
                        break
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        parsed = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    pid = parsed.get("id")
                    if pid not in pending_ids:
                        continue
                    if parsed.get("isDuringSearch"):
                        continue
                    pending_ids.pop(pid, None)
                    if "error" not in parsed and not parsed.get("noResults"):
                        followup_resps[pid] = parsed

            # Map responses back to candidates using exact recorded sub_qid (thread-safe)
            for sub_resp_id, kind, cand in sent_specs:
                sub_resp = followup_resps.get(sub_resp_id)
                if not sub_resp:
                    continue
                sub_infos = sub_resp.get("moveInfos") or []
                sub_root = sub_resp.get("rootInfo") or {}
                sub_actual_visits = int(sub_root.get("visits", 0))
                root_mv_visits = int(cand.get("_rootVisits", 0))
                cand["_effectiveVisits"] = max(root_mv_visits, sub_actual_visits)
                if kind == "right" and sub_infos:
                    # Only replace root PV if Stage-2 searched at least as deeply as root did on this move
                    opp1 = sub_infos[0]
                    opp1_pv = _trim_ko_pv([cand["gtp"]] + list(opp1.get("pv") or [opp1.get("move", "")]), 18)
                    if opp1_pv and (sub_actual_visits >= root_mv_visits or len(opp1_pv) > len(cand.get("pv") or [])):
                        cand["pv"] = opp1_pv
                    # If Stage-2 searched deeper than root on this candidate, update its scoreLead/winrate too
                    # so a hallucinated #1 is immediately demoted if Stage-2 refutes it!
                    if sub_actual_visits >= root_mv_visits:
                        wr_after = _mover_winrate(float(sub_root.get("winrate", 0.5)), to_play)
                        sc_after = _mover_score_lead(float(sub_root.get("scoreLead", 0.0)), to_play)
                        cand["winrate"] = round(wr_after * 100.0, 1)
                        cand["scoreLead"] = round(sc_after, 1)
                    if len(sub_infos) >= 2:
                        opp2 = sub_infos[1]
                        opp2_visits = int(opp2.get("visits", 0))
                        opp1_sc = float(opp1.get("scoreLead", 0.0))
                        opp2_sc = float(opp2.get("scoreLead", 0.0))
                        if opp2_visits >= 12 or abs(opp1_sc - opp2_sc) <= 4.0:
                            opp2_pv = _trim_ko_pv([cand["gtp"]] + list(opp2.get("pv") or [opp2.get("move", "")]), 18)
                            if len(opp2_pv) >= 2:
                                cand["extraPvs"] = [opp2_pv]
                    tree_expanded = True
                elif kind == "wrong" and sub_infos:
                    ref_info = sub_infos[0]
                    ref_pv = _trim_ko_pv([cand["gtp"]] + list(ref_info.get("pv") or [ref_info.get("move", "")]), 16)
                    if ref_pv and (sub_actual_visits >= root_mv_visits or len(ref_pv) > len(cand.get("pv") or [])):
                        cand["pv"] = ref_pv
                    # Only overwrite root's winrate/scoreLead when Stage-2 actually searched deeper than root
                    # (e.g. policy-injected or low-visit wrong candidates), never downgrade a deep root eval!
                    if sub_actual_visits >= root_mv_visits:
                        wr_after = _mover_winrate(float(sub_root.get("winrate", 0.5)), to_play)
                        sc_after = _mover_score_lead(float(sub_root.get("scoreLead", 0.0)), to_play)
                        cand["winrate"] = round(wr_after * 100.0, 1)
                        cand["scoreLead"] = round(sc_after, 1)
                    cand["deepRefuted"] = True
                    tree_expanded = True

            # Re-sort combined list with visit-verified scoreLead ranking
            best_moves = right_list + chosen_wrongs
            _sort_candidates_tsumego(best_moves)
        else:
            best_moves = raw_candidates[:4]

        for bm in best_moves:
            eff_v = int(bm.pop("_effectiveVisits", bm.get("_rootVisits", 0)))
            bm.pop("_rootVisits", None)
            bm["visits"] = eff_v

        ownership_encoded = encode_ownership_map(resp.get("ownership"), board_size)
        elapsed_ms = round((time.monotonic() - t0) * 1000.0, 1)
        return {
            "blackWinrate": black_wr,
            "blackScoreLead": black_sc,
            "toPlay": to_play,
            "bestMoves": best_moves,
            "ownershipMap": ownership_encoded,
            "visits": int(root.get("visits", visits)),
            "elapsedMs": elapsed_ms,
            "engine": "gpu",
            "localRestricted": local_restricted,
            "treeExpanded": tree_expanded,
            "tsumegoFrameApplied": frame_applied,
            "wallColor": detected_wall,
        }


def _mover_winrate(black_wr: float, mover_color: str) -> float:
    return black_wr if mover_color == "B" else (1.0 - black_wr)


def _mover_score_lead(black_lead: float, mover_color: str) -> float:
    return black_lead if mover_color == "B" else -black_lead


_HANDICAP_POINTS: dict[int, list[tuple[int, int]]] = {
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


def _get_handicap_stones(board_size: int, handicap: int) -> list[tuple[int, int]]:
    if handicap < 2:
        return []
    pts = _HANDICAP_POINTS.get(board_size)
    if not pts:
        return []
    c = min(handicap, 9)
    order = {
        2: [0, 1],
        3: [0, 1, 2],
        4: [0, 1, 2, 3],
        5: [0, 1, 2, 3, 4],
        6: [0, 1, 2, 3, 5, 6],
        7: [0, 1, 2, 3, 5, 6, 4],
        8: [0, 1, 2, 3, 5, 6, 7, 8],
        9: [0, 1, 2, 3, 4, 5, 6, 7, 8],
    }
    return [pts[i] for i in order[c]]


def _can_replay_clean_moves(
    moves: list[dict[str, Any]] | None,
    to_play: str,
    board_size: int,
    handicap: int = 0,
) -> bool:
    if not moves:
        return False
    expected_first = "W" if handicap >= 2 else "B"
    prev_color: str | None = None
    for idx, mv in enumerate(moves):
        color = "W" if mv.get("color") == "W" else "B"
        if idx == 0 and handicap >= 2 and color != expected_first:
            return False
        if prev_color is not None and color == prev_color:
            return False
        is_pass = bool(mv.get("isPass") or mv.get("type") == "pass")
        if not is_pass:
            mx, my = int(mv.get("x", -1)), int(mv.get("y", -1))
            if mx < 0 or my < 0 or mx >= board_size or my >= board_size:
                return False
        prev_color = color
    next_after = "W" if prev_color == "B" else "B"
    return next_after == to_play


def _stage_for_move(move_number: int, total_moves: int, board_size: int) -> str:
    if board_size == 9:
        if move_number <= 14:
            return "布局"
        if move_number >= max(35, int(total_moves * 0.72)):
            return "收官"
        return "中盘"
    if board_size == 13:
        if move_number <= 28:
            return "布局"
        if move_number >= max(85, int(total_moves * 0.74)):
            return "收官"
        return "中盘"
    if move_number <= 45:
        return "布局"
    if move_number >= max(150, int(total_moves * 0.75)):
        return "收官"
    return "中盘"


def _stage_key(stage_cn: str) -> str:
    if stage_cn == "布局":
        return "opening"
    if stage_cn == "收官":
        return "endgame"
    return "middlegame"


def _same_side_dead_zone(
    b_wr_before: float, b_sc_before: float, b_wr_after: float, b_sc_after: float
) -> bool:
    """True iff BOTH before and after are decisively decided for the SAME player (never masks a polarity-flipping mega-blunder!)."""
    black_won_before = b_wr_before >= 0.97 and b_sc_before >= 15.0
    black_won_after = b_wr_after >= 0.97 and b_sc_after >= 15.0
    white_won_before = b_wr_before <= 0.03 and b_sc_before <= -15.0
    white_won_after = b_wr_after <= 0.03 and b_sc_after <= -15.0
    return (black_won_before and black_won_after) or (white_won_before and white_won_after)


def encode_ownership_map(
    flat_ownership: Any, board_size: int
) -> str | None:
    """Quantizes KataGo [-1, +1] ownership grid into a compact ASCII string ('0'..'8', 361 chars for 19x19)."""
    if not isinstance(flat_ownership, list) or len(flat_ownership) != board_size * board_size:
        return None
    chars: list[str] = []
    for raw in flat_ownership:
        v = max(-1.0, min(1.0, float(raw)))
        bucket = int(round((v + 1.0) * 4.0))
        bucket = max(0, min(8, bucket))
        chars.append(str(bucket))
    return "".join(chars)


def classify_mistake_type(
    *,
    stage: str,
    wr_drop_pct: float,
    sc_loss_pts: float,
    best_xy: tuple[int, int] | None,
    prev_xy: tuple[int, int] | None,
) -> str:
    """Zero-cost heuristic classifying a key moment into local_fight | direction | life_death | endgame."""
    if stage == "收官":
        return "endgame"
    if wr_drop_pct >= 25.0 or sc_loss_pts >= 10.0:
        return "life_death"
    if best_xy is not None and prev_xy is not None:
        dist = abs(best_xy[0] - prev_xy[0]) + abs(best_xy[1] - prev_xy[1])
        if dist >= 7:
            return "direction"
        if dist <= 4:
            return "local_fight"
    return "local_fight"


def compute_game_accuracy_stats(
    game: dict[str, Any], pass1: dict[int, dict[str, Any]]
) -> dict[str, Any]:
    """
    Computes opponent-aware Black & White accuracy metrics strictly on active fighting turns
    (excluding dead-zone garbage moves where both before and after are >=97% / <=3% and >=15 pts).
    Uses capped score loss (max 5.0 pts/move) + separate blunder count (>=5.0 pts) so one
    isolated life-and-death blunder never distorts baseline strength tracking.
    """
    moves = game["moves"]
    total = len(moves)
    board_size = int(game["boardSize"])
    start_turn = 4 if board_size == 9 else 8

    def _blank_side() -> dict[str, Any]:
        return {
            "moves": 0,
            "top1Hits": 0,
            "cappedLossSum": 0.0,
            "blunders": 0,
            "stages": {
                "opening": {"moves": 0, "cappedLossSum": 0.0},
                "middlegame": {"moves": 0, "cappedLossSum": 0.0},
                "endgame": {"moves": 0, "cappedLossSum": 0.0},
            },
        }

    accum = {"B": _blank_side(), "W": _blank_side()}

    for t in range(start_turn, total):
        mv = moves[t]
        if mv["pass"]:
            continue
        before = pass1.get(t)
        after = pass1.get(t + 1)
        if not before or not after:
            continue

        b_root = before.get("rootInfo") or {}
        a_root = after.get("rootInfo") or {}
        b_wr_before = float(b_root.get("winrate", 0.5))
        b_sc_before = float(b_root.get("scoreLead", 0.0))
        b_wr_after = float(a_root.get("winrate", 0.5))
        b_sc_after = float(a_root.get("scoreLead", 0.0))

        # Skip pure dead-zone moves (both before AND after hopelessly decided for the SAME player)
        if _same_side_dead_zone(b_wr_before, b_sc_before, b_wr_after, b_sc_after):
            continue

        mover = mv["color"]
        if mover not in accum:
            continue
        sc_before = _mover_score_lead(b_sc_before, mover)
        sc_after = _mover_score_lead(b_sc_after, mover)
        sc_drop = max(0.0, sc_before - sc_after)
        capped = min(5.0, sc_drop)

        side = accum[mover]
        side["moves"] += 1
        side["cappedLossSum"] += capped
        if sc_drop >= 5.0:
            side["blunders"] += 1

        move_infos = before.get("moveInfos") or []
        if move_infos and (move_infos[0].get("move") or "").upper() == mv["gtp"].upper():
            side["top1Hits"] += 1

        st_key = _stage_key(_stage_for_move(t + 1, total, board_size))
        side["stages"][st_key]["moves"] += 1
        side["stages"][st_key]["cappedLossSum"] += capped

    def _finalize(side: dict[str, Any]) -> dict[str, Any]:
        cnt = side["moves"]
        stages_out: dict[str, Any] = {}
        for sk, sv in side["stages"].items():
            sm = sv["moves"]
            stages_out[sk] = {
                "moves": sm,
                "avgCappedLoss": round(sv["cappedLossSum"] / sm, 2) if sm > 0 else None,
            }
        return {
            "moves": cnt,
            "top1Pct": round((side["top1Hits"] / cnt) * 100.0, 1) if cnt > 0 else 0.0,
            "avgCappedLoss": round(side["cappedLossSum"] / cnt, 2) if cnt > 0 else 0.0,
            "blunders": side["blunders"],
            "byStage": stages_out,
        }

    return {"black": _finalize(accum["B"]), "white": _finalize(accum["W"])}


def extract_move_best_pvs(
    game: dict[str, Any], pass1: dict[int, dict[str, Any]], max_pv_len: int = 8
) -> list[str]:
    """
    Extracts a compact flat array of per-move Top-1 PVs ("Q16,D4,R14,...") from Pass 1.
    Zero extra GPU compute; ~6 KB for a 250-move game. Stored only for pro/teacher games.
    """
    total = len(game["moves"])
    out: list[str] = []
    for t in range(total):
        r = pass1.get(t)
        infos = (r.get("moveInfos") or []) if r else []
        if infos:
            pv = [str(m).upper() for m in (infos[0].get("pv") or [])[:max_pv_len] if m]
            if not pv and infos[0].get("move"):
                pv = [str(infos[0]["move"]).upper()]
            out.append(",".join(pv))
        else:
            out.append("")
    return out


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

    candidates: list[tuple[int, str, float]] = []
    fallback_candidates: list[tuple[int, str, float]] = []
    for t in range(start_turn, total):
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
        b_wr_before = float(b_root.get("winrate", 0.5))
        b_wr_after = float(a_root.get("winrate", 0.5))
        b_sc_before = float(b_root.get("scoreLead", 0.0))
        b_sc_after = float(a_root.get("scoreLead", 0.0))

        # Per-move dead-zone skip: ignore meaningless blunders strictly inside hopeless garbage time
        # for the SAME side (never blind-truncates later comebacks, never skips polarity-flipping mega-blunders!)
        if _same_side_dead_zone(b_wr_before, b_sc_before, b_wr_after, b_sc_after):
            continue

        wr_before = _mover_winrate(b_wr_before, mover)
        wr_after = _mover_winrate(b_wr_after, mover)
        sc_before = _mover_score_lead(b_sc_before, mover)
        sc_after = _mover_score_lead(b_sc_after, mover)

        wr_drop = max(0.0, wr_before - wr_after)
        sc_drop = max(0.0, sc_before - sc_after)

        # Check mistake (问题手): either combined winrate+score drop OR clear score loss
        if (wr_drop >= wr_drop_min and sc_drop >= score_drop_min) or sc_drop >= solo_score_min:
            impact = wr_drop * 100.0 + sc_drop * 1.8
            candidates.append((t, "mistake", impact))
            continue

        # Check true brilliant move (真妙手) using KataGo policy prior (Policy Surprise filter!):
        # 1) Must be in an active fighting winrate band (10%..90%)
        # 2) Must NOT be an obvious / forcing "至此一手" move (top1.prior <= 0.25)
        # 3) Must beat a tempting human alternative (prior >= 0.12 or >= 0.8 * top1_prior) by clear margin
        move_infos = before.get("moveInfos") or []
        brilliant_hit = False
        if len(move_infos) >= 2 and 0.10 <= wr_before <= 0.90:
            top1 = move_infos[0]
            if (top1.get("move") or "").upper() == mv["gtp"].upper():
                top1_prior = float(top1.get("prior", 1.0))
                if top1_prior <= 0.25:
                    wr1 = _mover_winrate(float(top1.get("winrate", 0.5)), mover)
                    sc1 = _mover_score_lead(float(top1.get("scoreLead", 0.0)), mover)
                    best_trap_gap_wr = 0.0
                    best_trap_gap_sc = 0.0
                    for alt in move_infos[1:]:
                        alt_prior = float(alt.get("prior", 0.0))
                        if alt_prior < 0.12:
                            continue
                        wr_alt = _mover_winrate(float(alt.get("winrate", 0.5)), mover)
                        sc_alt = _mover_score_lead(float(alt.get("scoreLead", 0.0)), mover)
                        g_wr = wr1 - wr_alt
                        g_sc = sc1 - sc_alt
                        if (g_wr >= wr_drop_min and g_sc >= score_drop_min) or g_sc >= solo_score_min:
                            if g_wr * 95.0 + g_sc * 1.5 > best_trap_gap_wr * 95.0 + best_trap_gap_sc * 1.5:
                                best_trap_gap_wr = g_wr
                                best_trap_gap_sc = g_sc
                    if best_trap_gap_wr > 0.0 or best_trap_gap_sc > 0.0:
                        # Slightly lower weight than major blunders so mistakes always take priority
                        impact = best_trap_gap_wr * 70.0 + best_trap_gap_sc * 1.1
                        candidates.append((t, "brilliant", impact))
                        brilliant_hit = True

        # Keep meaningful secondary swings so we always top up to `max_moments` (e.g. 5) in tight high-dan games
        if not brilliant_hit and (wr_drop >= 0.02 or sc_drop >= 1.0):
            fallback_candidates.append((t, "mistake", wr_drop * 100.0 + sc_drop * 1.8))

    # Greedy selection by impact with minimum spacing & max 2 brilliant moves per game
    candidates.sort(key=lambda item: item[2], reverse=True)
    picked: list[tuple[int, str, float]] = []
    brilliant_count = 0
    for item in candidates:
        if item[1] == "brilliant" and brilliant_count >= 2:
            continue
        if any(abs(item[0] - prev[0]) < min_move_gap for prev in picked):
            continue
        picked.append(item)
        if item[1] == "brilliant":
            brilliant_count += 1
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
            continue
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

    # If Pass 1 flagged a mistake, but Pass 2 deep search proved the played move is actually co-best
    # (already inside right_moves with negligible drop), skip emitting a bogus "恶手" puzzle!
    if kind == "mistake" and played_xy and any(
        rm["x"] == played_xy[0] and rm["y"] == played_xy[1] for rm in right_moves
    ) and wr_drop_pct < 2.0 and sc_loss_pts < 1.0:
        return None

    prev_mv = game["moves"][turn_index - 1] if turn_index > 0 else None
    prev_xy = (
        (int(prev_mv["x"]), int(prev_mv["y"]))
        if prev_mv and not prev_mv["pass"] and prev_mv["x"] is not None
        else None
    )
    best_xy = (int(right_moves[0]["x"]), int(right_moves[0]["y"]))
    mistake_type = classify_mistake_type(
        stage=stage,
        wr_drop_pct=wr_drop_pct,
        sc_loss_pts=sc_loss_pts,
        best_xy=best_xy,
        prev_xy=prev_xy,
    )
    ownership_encoded = (
        encode_ownership_map(deep_before.get("ownership"), board_size)
        if category in ("pro", "teacher")
        else None
    )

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
        "mistakeType": mistake_type,
        "aiHighlight": ["妙手" if kind == "brilliant" else "恶手"],
        "status": "ready",
    }
    if ownership_encoded:
        puzzle["ownershipMap"] = ownership_encoded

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
    is_pro_or_teacher = category in ("pro", "teacher")
    game_stats = compute_game_accuracy_stats(game, pass1) if is_pro_or_teacher else None
    move_best_pvs = extract_move_best_pvs(game, pass1, max_pv_len=8) if is_pro_or_teacher else []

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
            "gameStats": game_stats,
            "moveBestPvs": move_best_pvs,
        }

    # Pass 2: deep analysis on selected key turns (+ turn+1 for played-move refutation PV)
    # Only request ownership heatmap for pro/teacher games (0 Firestore bloat on student games)
    deep_turns_set: set[int] = set()
    for t, kind, _ in picked:
        deep_turns_set.add(t)
        if kind == "mistake" and t + 1 <= total_moves:
            deep_turns_set.add(t + 1)

    deep_res = engine.query_turns(
        game=game,
        analyze_turns=sorted(deep_turns_set),
        max_visits=deep_visits,
        include_ownership=is_pro_or_teacher,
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
        "gameStats": game_stats,
        "moveBestPvs": move_best_pvs,
    }

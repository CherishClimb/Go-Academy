"""Unit tests for cloudrun-katago SGF core & Academy key-moment builder."""

from pathlib import Path
import sys
import unittest

CLOUDRUN_DIR = Path(__file__).resolve().parent.parent / "cloudrun-katago"
sys.path.insert(0, str(CLOUDRUN_DIR))

from analyzer import (
    build_key_moment_from_deep,
    extract_winrate_curves,
    select_key_turns_from_pass1,
)
from sgf_core import build_board_snapshots, normalize_komi, parse_sgf_mainline


class CloudRunKataGoTests(unittest.TestCase):
    def test_teacher_high_dan_threshold_and_topup_to_5(self) -> None:
        # 50-move game where 1 move drops 12% and 4 other moves drop 3-6% (typical 5D game!)
        moves_sgf = "".join(
            f";{'B' if i % 2 == 0 else 'W'}[{chr(97 + (i % 15))}{chr(97 + (i // 15) + 2)}]"
            for i in range(50)
        )
        sgf = f"(;FF[4]GM[1]SZ[19]KM[7.5]{moves_sgf})"
        game = parse_sgf_mainline(sgf)

        # Create 5 spaced swings at turns 10 (12%), 18 (6%), 26 (5.5%), 34 (4%), 42 (3%)
        wr = 0.50
        sc = 0.0
        pass1 = {}
        swing_map = {10: (0.12, 3.5), 18: (0.06, 2.0), 26: (0.055, 1.8), 34: (0.04, 1.4), 42: (0.03, 1.2)}
        for t in range(51):
            pass1[t] = {"rootInfo": {"winrate": wr, "scoreLead": sc}, "moveInfos": []}
            if t in swing_map:
                dwr, dsc = swing_map[t]
                # Even turns are Black moves -> drop Black wr/sc
                wr = max(0.05, wr - dwr)
                sc -= dsc

        picked = select_key_turns_from_pass1(
            game=game, pass1=pass1, category="teacher", max_moments=5
        )
        self.assertEqual(len(picked), 5)
        self.assertEqual([t for t, _, _ in picked], [10, 18, 26, 34, 42])

        bwr, bsc = extract_winrate_curves(pass1, 50)
        self.assertEqual(len(bwr), 51)
        self.assertEqual(len(bsc), 51)
        self.assertAlmostEqual(bwr[0], 50.0)
        self.assertLess(bwr[11], bwr[10])

    def test_fox_weiqi_komi_and_tt_pass(self) -> None:
        self.assertEqual(normalize_komi(375, "chinese", 0), 7.5)
        self.assertEqual(normalize_komi(650, "japanese", 0), 6.5)
        self.assertEqual(normalize_komi(3.75, "chinese", 0), 7.5)
        self.assertEqual(normalize_komi(7.5, "chinese", 0), 7.5)
        sgf = "(;FF[4]GM[1]SZ[19]KM[375]RU[Chinese];B[pd];W[dp];B[tt];W[pp])"
        game = parse_sgf_mainline(sgf)
        self.assertEqual(game["komi"], 7.5)
        self.assertTrue(game["moves"][2]["pass"])
        self.assertEqual(game["moves"][2]["gtp"], "pass")

    def test_parse_sgf_and_capture_snapshots(self) -> None:
        # 9x9 corner capture: Black surrounds White at (0,0) and captures on move 4
        sgf = "(;FF[4]GM[1]SZ[9]KM[7.5]RU[Chinese];W[aa];B[ba];W[ee];B[ab])"
        game = parse_sgf_mainline(sgf)
        self.assertEqual(game["boardSize"], 9)
        self.assertEqual(len(game["moves"]), 4)
        snaps = build_board_snapshots(game)
        self.assertEqual(len(snaps), 5)
        # Before move 4 (index 3): W(0,0), B(1,0), W(4,4)
        self.assertEqual(len(snaps[3]), 3)
        # After move 4 (index 4): W(0,0) captured! Only B(1,0), B(0,1), W(4,4) remain
        coords = {(s["x"], s["y"], s["color"]) for s in snaps[4]}
        self.assertNotIn((0, 0, "W"), coords)
        self.assertIn((1, 0, "B"), coords)
        self.assertIn((0, 1, "B"), coords)
        self.assertIn((4, 4, "W"), coords)

    def test_select_key_turns_and_build_moment(self) -> None:
        # Build a 16-move 19x19 game with a clear mistake at move 10 (turn index 9)
        moves_sgf = "".join(
            f";{'B' if i % 2 == 0 else 'W'}[{chr(97 + (i % 10))}{chr(97 + (i // 10) + 3)}]"
            for i in range(16)
        )
        sgf = f"(;FF[4]GM[1]SZ[19]KM[7.5]{moves_sgf})"
        game = parse_sgf_mainline(sgf)
        snaps = build_board_snapshots(game)

        # Fake Pass 1 where turn 9 (White move #10) drops White winrate by 22% & 8 pts
        pass1 = {}
        for t in range(len(game["moves"]) + 1):
            if t <= 9:
                pass1[t] = {"rootInfo": {"winrate": 0.50, "scoreLead": 0.0}, "moveInfos": []}
            else:
                pass1[t] = {"rootInfo": {"winrate": 0.72, "scoreLead": 8.0}, "moveInfos": []}

        picked = select_key_turns_from_pass1(
            game=game, pass1=pass1, category="student", max_moments=5
        )
        self.assertEqual(len(picked), 1)
        turn_idx, kind, _ = picked[0]
        self.assertEqual(turn_idx, 9)
        self.assertEqual(kind, "mistake")

        deep_before = {
            "rootInfo": {"winrate": 0.50, "scoreLead": 0.0},
            "moveInfos": [
                {"move": "Q16", "winrate": 0.49, "scoreLead": -0.2, "pv": ["Q16", "D4", "Q4"]},
                {"move": "R16", "winrate": 0.51, "scoreLead": 0.3, "pv": ["R16", "Q16", "P17"]},
                {"move": "C3", "winrate": 0.65, "scoreLead": 5.5, "pv": ["C3", "Q16", "R14"]},
            ],
        }
        deep_after = {
            "rootInfo": {"winrate": 0.72, "scoreLead": 8.0},
            "moveInfos": [
                {"move": "Q16", "winrate": 0.72, "scoreLead": 8.0, "pv": ["Q16", "O17"]},
            ],
        }

        moment = build_key_moment_from_deep(
            analysis_id="game_123",
            game=game,
            stones_before=snaps[9],
            turn_index=9,
            kind="mistake",
            deep_before=deep_before,
            deep_after=deep_after,
            category="student",
        )
        self.assertIsNotNone(moment)
        assert moment is not None
        self.assertEqual(moment["moveNumber"], 10)
        self.assertEqual(moment["kind"], "mistake")
        puzzle = moment["puzzle"]
        self.assertEqual(puzzle["toPlay"], "W")
        self.assertEqual(len(puzzle["rightMoves"]), 2)
        self.assertGreaterEqual(len(puzzle["wrongMoves"]), 2)
        # Ensure Firestore nesting depth stays well below Firestore's 20-level limit (no nested moves.children)
        self.assertNotIn("moves", puzzle)

        def max_depth(obj, depth=0):
            if isinstance(obj, dict):
                return max((max_depth(v, depth + 1) for v in obj.values()), default=depth + 1)
            if isinstance(obj, list):
                for item in obj:
                    self.assertFalse(isinstance(item, list), "Firestore forbids arrays inside arrays")
                return max((max_depth(v, depth + 1) for v in obj), default=depth + 1)
            return depth

        doc_shape = {"moments": [moment]}
        self.assertLessEqual(max_depth(doc_shape), 10)


if __name__ == "__main__":
    unittest.main()

import unittest

from analyzer import (
    classify_mistake_type,
    compute_game_accuracy_stats,
    encode_ownership_map,
    extract_move_best_pvs,
    select_key_turns_from_pass1,
)


def _make_game(num_moves: int) -> dict:
    moves = []
    for i in range(num_moves):
        color = "B" if i % 2 == 0 else "W"
        moves.append(
            {
                "color": color,
                "pass": False,
                "x": (i * 3) % 19,
                "y": (i * 5) % 19,
                "gtp": "D4" if i % 2 == 0 else "Q16",
            }
        )
    return {"boardSize": 19, "rules": "chinese", "komi": 7.5, "initialStones": [], "moves": moves}


class AnalyzerUpgradesTest(unittest.TestCase):
    def test_forcing_move_high_prior_never_marked_brilliant(self):
        game = _make_game(20)
        pass1 = {
            t: {"rootInfo": {"winrate": 0.5, "scoreLead": 0.0}, "moveInfos": []}
            for t in range(21)
        }
        # Turn 10: Black plays D4, huge gap over 2nd move (+40%, +18 pts),
        # BUT prior=0.88 (obvious forcing connect / 至此一手) -> MUST NOT be brilliant!
        pass1[10]["moveInfos"] = [
            {"move": "D4", "prior": 0.88, "winrate": 0.55, "scoreLead": 1.0, "pv": ["D4", "Q16"]},
            {"move": "C3", "prior": 0.04, "winrate": 0.15, "scoreLead": -17.0, "pv": ["C3"]},
        ]
        # Turn 16: Black plays D4 with low prior=0.14 beating tempting alt C3 (prior=0.42) by +12% / +4 pts -> TRUE brilliant!
        pass1[16]["moveInfos"] = [
            {"move": "D4", "prior": 0.14, "winrate": 0.62, "scoreLead": 3.5, "pv": ["D4", "Q16"]},
            {"move": "C3", "prior": 0.42, "winrate": 0.50, "scoreLead": -0.5, "pv": ["C3"]},
        ]
        picked = select_key_turns_from_pass1(game=game, pass1=pass1, category="teacher", max_moments=5)
        turns_by_kind = {(t, k) for t, k, _ in picked}
        self.assertNotIn((10, "brilliant"), turns_by_kind)
        self.assertIn((16, "brilliant"), turns_by_kind)

    def test_dead_zone_skips_hopeless_move_but_catches_later_comeback_throw(self):
        game = _make_game(40)
        pass1 = {
            t: {"rootInfo": {"winrate": 0.5, "scoreLead": 0.0}, "moveInfos": []}
            for t in range(41)
        }
        # Turns 14..26: Black stays overwhelmingly ahead (99%, +19 pts)
        for t in range(14, 27):
            pass1[t]["rootInfo"] = {"winrate": 0.99, "scoreLead": 19.0}
        # Turn 15 (White): already hopeless (Black 99%, +19) -> drops to 99.8%, +25 -> SKIP!
        pass1[16]["rootInfo"] = {"winrate": 0.998, "scoreLead": 25.0}
        # Turn 26 (Black): was 99% (+19 pts), blunders huge dragon down to 55% (+1.5 pts) -> MUST CATCH!
        pass1[27]["rootInfo"] = {"winrate": 0.55, "scoreLead": 1.5}
        for t in range(28, 41):
            pass1[t]["rootInfo"] = {"winrate": 0.55, "scoreLead": 1.5}

        picked = select_key_turns_from_pass1(game=game, pass1=pass1, category="teacher", max_moments=5)
        picked_turns = [t for t, _, _ in picked]
        self.assertNotIn(15, picked_turns)
        self.assertIn(26, picked_turns)

    def test_dead_zone_polarity_flip_mega_blunder_never_skipped(self):
        game = _make_game(24)
        pass1 = {
            t: {"rootInfo": {"winrate": 0.99, "scoreLead": 20.0}, "moveInfos": []}
            for t in range(25)
        }
        # Turn 14 (Black): flips from +99% (+20) directly to 1% (-20) -> MUST be caught!
        for t in range(15, 25):
            pass1[t]["rootInfo"] = {"winrate": 0.01, "scoreLead": -20.0}
        picked = select_key_turns_from_pass1(game=game, pass1=pass1, category="teacher", max_moments=5)
        self.assertIn(14, [t for t, _, _ in picked])

    def test_accuracy_stats_caps_single_blunder_and_skips_dead_zone(self):
        game = _make_game(14)
        pass1 = {
            t: {
                "rootInfo": {"winrate": 0.5, "scoreLead": 0.0},
                "moveInfos": [{"move": "D4" if t % 2 == 0 else "Q16", "pv": ["D4", "Q16"]}],
            }
            for t in range(15)
        }
        # Turn 10 (Black): massive 20-pt blunder -> capped at 5.0 pts, counted as 1 blunder
        pass1[10]["rootInfo"] = {"winrate": 0.5, "scoreLead": 0.0}
        pass1[11]["rootInfo"] = {"winrate": 0.05, "scoreLead": -20.0}
        # Turn 12 (Black): dead zone both before & after -> excluded from stats!
        pass1[12]["rootInfo"] = {"winrate": 0.01, "scoreLead": -22.0}
        pass1[13]["rootInfo"] = {"winrate": 0.01, "scoreLead": -28.0}

        stats = compute_game_accuracy_stats(game, pass1)
        self.assertEqual(stats["black"]["blunders"], 1)
        # Turn 8 (0 loss) + Turn 10 (capped 5.0) = 2 moves -> 2.5 avgCappedLoss (turn 12 excluded!)
        self.assertEqual(stats["black"]["moves"], 2)
        self.assertAlmostEqual(stats["black"]["avgCappedLoss"], 2.5, places=2)

    def test_encode_ownership_and_best_pvs_and_mistake_type(self):
        encoded = encode_ownership_map([-1.0, -0.5, 0.0, 1.0], 2)
        self.assertEqual(encoded, "0248")
        self.assertIsNone(encode_ownership_map([0.0], 2))

        game = _make_game(3)
        pass1 = {
            0: {"moveInfos": [{"move": "Q16", "pv": ["Q16", "D4", "R14"]}]},
            1: {"moveInfos": [{"move": "D16", "pv": ["D16", "Q4"]}]},
            2: {"moveInfos": []},
        }
        pvs = extract_move_best_pvs(game, pass1, max_pv_len=8)
        self.assertEqual(pvs, ["Q16,D4,R14", "D16,Q4", ""])

        self.assertEqual(
            classify_mistake_type(
                stage="中盘", wr_drop_pct=32.0, sc_loss_pts=14.0, best_xy=(3, 3), prev_xy=(4, 3)
            ),
            "life_death",
        )
        self.assertEqual(
            classify_mistake_type(
                stage="中盘", wr_drop_pct=8.0, sc_loss_pts=3.0, best_xy=(15, 15), prev_xy=(3, 3)
            ),
            "direction",
        )
        self.assertEqual(
            classify_mistake_type(
                stage="中盘", wr_drop_pct=8.0, sc_loss_pts=3.0, best_xy=(4, 4), prev_xy=(3, 3)
            ),
            "local_fight",
        )
        self.assertEqual(
            classify_mistake_type(
                stage="收官", wr_drop_pct=8.0, sc_loss_pts=3.0, best_xy=(4, 4), prev_xy=(3, 3)
            ),
            "endgame",
        )


if __name__ == "__main__":
    unittest.main()

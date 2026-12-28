import unittest

from scorer import (
    can_replay_clean_moves,
    deduplicate_initial_stones,
    extract_dead_stones_from_ownership,
    get_handicap_stones,
    reshape_ownership,
    to_gtp_coord,
)


class ScorerHelpersTest(unittest.TestCase):
    def test_gtp_coord_skips_letter_i(self):
        self.assertEqual(to_gtp_coord(0, 0, 19), "A19")
        self.assertEqual(to_gtp_coord(7, 0, 19), "H19")
        self.assertEqual(to_gtp_coord(8, 0, 19), "J19")
        self.assertEqual(to_gtp_coord(18, 18, 19), "T1")
        self.assertEqual(to_gtp_coord(-1, -1, 19), "pass")

    def test_handicap_stones_standard_counts(self):
        self.assertEqual(len(get_handicap_stones(19, 4)), 4)
        self.assertEqual(len(get_handicap_stones(9, 2)), 2)
        self.assertEqual(get_handicap_stones(19, 0), [])

    def test_extract_dead_stones_respects_connected_chains_and_seki(self):
        board = [
            ["B", "W", None, None, None],
            ["B", "W", None, None, None],
            [None, None, "B", "W", None],
            [None, None, None, None, None],
            [None, None, None, None, None],
        ]
        # (0,0)-(0,1) Black group strongly owned by White (-0.9) -> dead
        # (1,0)-(1,1) White group strongly owned by White (-0.9) -> alive
        # (2,2) Black and (3,2) White near 0.0 (seki) -> both stay alive
        ownership = [
            [-0.92, -0.95, -0.8, -0.5, 0.0],
            [-0.88, -0.90, -0.8, -0.5, 0.0],
            [0.0, 0.0, 0.05, -0.05, 0.0],
            [0.0, 0.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, 0.0, 0.0, 0.0],
        ]
        dead = extract_dead_stones_from_ownership(board, ownership)
        self.assertEqual(dead, ["0,0", "0,1"])

    def test_reshape_ownership_validates_length(self):
        grid = reshape_ownership([0.1, -0.2, 0.3, -0.4], 2)
        self.assertEqual(grid, [[0.1, -0.2], [0.3, -0.4]])
        with self.assertRaises(ValueError):
            reshape_ownership([0.1, 0.2], 2)

    def test_can_replay_clean_moves_and_deduplicate_stones(self):
        # Clean alternating B -> W -> next B
        clean = [
            {"color": "B", "x": 3, "y": 3, "isPass": False},
            {"color": "W", "x": 15, "y": 15, "isPass": False},
        ]
        self.assertTrue(can_replay_clean_moves(clean, "B", 19, handicap=0))
        # Wrong to_play (teacher manually switched stoneMode to W) -> must return False so stones fallback is used!
        self.assertFalse(can_replay_clean_moves(clean, "W", 19, handicap=0))
        # Consecutive same-color stones -> False
        same_color = [
            {"color": "B", "x": 3, "y": 3, "isPass": False},
            {"color": "B", "x": 4, "y": 4, "isPass": False},
        ]
        self.assertFalse(can_replay_clean_moves(same_color, "W", 19, handicap=0))
        # Deduplication & bounds
        dedup = deduplicate_initial_stones(
            [
                {"x": 3, "y": 3, "color": "B"},
                {"x": 3, "y": 3, "color": "W"},
                {"x": 9, "y": 9, "color": "B"},
            ],
            board_size=9,
        )
        self.assertEqual(dedup, [["B", "D6"]])


if __name__ == "__main__":
    unittest.main()

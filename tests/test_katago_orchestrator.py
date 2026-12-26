import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

SRC_DIR = Path(__file__).resolve().parent.parent / "scripts" / "katago_work" / "src"
sys.path.insert(0, str(SRC_DIR))

from expand_local_variations import (  # noqa: E402
    compute_local_allow_moves,
    joseki_output_name,
    merge_nodes,
    solved_output_name,
)
from task_orchestrator import (  # noqa: E402
    compute_engine_fingerprint,
    compute_task_fingerprint,
    plan_task,
    record_file_success,
)


class TestKatagoOrchestrator(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.engine_dir = self.root / "_engine"
        self.engine_dir.mkdir(parents=True)
        self.model = self.engine_dir / "model.bin.gz"
        self.cfg = self.engine_dir / "analysis.cfg"
        self.model.write_bytes(b"fake-katago-model-v1")
        self.cfg.write_text("reportAnalysisWinratesAs = SIDETOMOVE\n", encoding="utf-8")

        self.task1_in = self.root / "01_katago_analysis" / "input"
        self.task1_out = self.root / "01_katago_analysis" / "output"
        self.task2_in = self.root / "02_local_variations" / "input"
        self.task2_out = self.root / "02_local_variations" / "output"
        self.task1_in.mkdir(parents=True)
        self.task1_out.mkdir(parents=True)
        self.task2_in.mkdir(parents=True)
        self.task2_out.mkdir(parents=True)

        self.script1 = self.root / "s1.py"
        self.script2 = self.root / "s2.py"
        self.script1.write_text("# v1", encoding="utf-8")
        self.script2.write_text("# v1", encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_three_layer_invalidation_engine_task_and_input(self) -> None:
        (self.task1_in / "game1.sgf").write_text("(;GM[1]SZ[19];B[pd])", encoding="utf-8")
        (self.task2_in / "drafts.json").write_text('{"puzzles":[]}', encoding="utf-8")

        eng_v1 = compute_engine_fingerprint(self.model, self.cfg)["hash"]
        t1_v1 = compute_task_fingerprint([self.script1], {"visits": 100})
        t2_v1 = compute_task_fingerprint([self.script2], {"visits": 150})

        # 1) Initial run: both tasks schedule their new files
        p1 = plan_task(
            task_id="01_katago_analysis",
            input_dir=self.task1_in,
            output_dir=self.task1_out,
            suffix=".sgf",
            engine_hash=eng_v1,
            task_hash=t1_v1,
            output_name_fn=lambda _n, rec: rec.get("outputFile", "") if isinstance(rec, dict) else "",
        )
        p2 = plan_task(
            task_id="02_local_variations",
            input_dir=self.task2_in,
            output_dir=self.task2_out,
            suffix=".json",
            engine_hash=eng_v1,
            task_hash=t2_v1,
            output_name_fn=lambda n, _rec: solved_output_name(n),
        )
        self.assertEqual([(f.input_path.name, f.reason) for f in p1.to_run], [("game1.sgf", "new_file")])
        self.assertEqual([(f.input_path.name, f.reason) for f in p2.to_run], [("drafts.json", "new_file")])

        # Mark both succeeded & create their output files
        (self.task1_out / "candidates_12252026.json").write_text("[]", encoding="utf-8")
        record_file_success(
            p1.manifest_path,
            engine_hash=eng_v1,
            task_hash=t1_v1,
            input_name="game1.sgf",
            input_hash=p1.to_run[0].input_hash,
            output_file="candidates_12252026.json",
        )
        (self.task2_out / "drafts_solved.json").write_text("{}", encoding="utf-8")
        record_file_success(
            p2.manifest_path,
            engine_hash=eng_v1,
            task_hash=t2_v1,
            input_name="drafts.json",
            input_hash=p2.to_run[0].input_hash,
            output_file="drafts_solved.json",
        )

        # 2) Nothing changed -> BOTH skip!
        p1_skip = plan_task(
            task_id="01_katago_analysis",
            input_dir=self.task1_in,
            output_dir=self.task1_out,
            suffix=".sgf",
            engine_hash=eng_v1,
            task_hash=t1_v1,
            output_name_fn=lambda _n, rec: rec.get("outputFile", "") if isinstance(rec, dict) else "",
        )
        p2_skip = plan_task(
            task_id="02_local_variations",
            input_dir=self.task2_in,
            output_dir=self.task2_out,
            suffix=".json",
            engine_hash=eng_v1,
            task_hash=t2_v1,
            output_name_fn=lambda n, _rec: solved_output_name(n),
        )
        self.assertEqual(len(p1_skip.to_run), 0)
        self.assertEqual(len(p2_skip.to_run), 0)

        # 3) Change ONLY task 2 visits -> ONLY task 2 re-runs (task_changed); task 1 still skips!
        t2_v2 = compute_task_fingerprint([self.script2], {"visits": 300})
        p1_still_skip = plan_task(
            task_id="01_katago_analysis",
            input_dir=self.task1_in,
            output_dir=self.task1_out,
            suffix=".sgf",
            engine_hash=eng_v1,
            task_hash=t1_v1,
            output_name_fn=lambda _n, rec: rec.get("outputFile", "") if isinstance(rec, dict) else "",
        )
        p2_rerun_param = plan_task(
            task_id="02_local_variations",
            input_dir=self.task2_in,
            output_dir=self.task2_out,
            suffix=".json",
            engine_hash=eng_v1,
            task_hash=t2_v2,
            output_name_fn=lambda n, _rec: solved_output_name(n),
        )
        self.assertEqual(len(p1_still_skip.to_run), 0)
        self.assertEqual([(f.input_path.name, f.reason) for f in p2_rerun_param.to_run], [("drafts.json", "task_changed")])

        # 4) Upgrade KataGo model -> BOTH task 1 and task 2 automatically re-run (engine_changed)!
        time.sleep(0.01)
        self.model.write_bytes(b"fake-katago-model-v2-stronger-28b")
        eng_v2 = compute_engine_fingerprint(self.model, self.cfg)["hash"]
        self.assertNotEqual(eng_v1, eng_v2)

        p1_eng = plan_task(
            task_id="01_katago_analysis",
            input_dir=self.task1_in,
            output_dir=self.task1_out,
            suffix=".sgf",
            engine_hash=eng_v2,
            task_hash=t1_v1,
            output_name_fn=lambda _n, rec: rec.get("outputFile", "") if isinstance(rec, dict) else "",
        )
        p2_eng = plan_task(
            task_id="02_local_variations",
            input_dir=self.task2_in,
            output_dir=self.task2_out,
            suffix=".json",
            engine_hash=eng_v2,
            task_hash=t2_v1,
            output_name_fn=lambda n, _rec: solved_output_name(n),
        )
        self.assertEqual([(f.input_path.name, f.reason) for f in p1_eng.to_run], [("game1.sgf", "engine_changed")])
        self.assertEqual([(f.input_path.name, f.reason) for f in p2_eng.to_run], [("drafts.json", "engine_changed")])

    def test_missing_output_and_orphan_warning(self) -> None:
        (self.task2_in / "pack_a.json").write_text('{"puzzles":[1]}', encoding="utf-8")
        eng = compute_engine_fingerprint(self.model, self.cfg)["hash"]
        th = compute_task_fingerprint([self.script2], {"visits": 150})

        p = plan_task(
            task_id="02_local_variations",
            input_dir=self.task2_in,
            output_dir=self.task2_out,
            suffix=".json",
            engine_hash=eng,
            task_hash=th,
            output_name_fn=lambda n, _rec: solved_output_name(n),
        )
        out_file = self.task2_out / "pack_a_solved.json"
        out_file.write_text("{}", encoding="utf-8")
        record_file_success(
            p.manifest_path,
            engine_hash=eng,
            task_hash=th,
            input_name="pack_a.json",
            input_hash=p.to_run[0].input_hash,
            output_file="pack_a_solved.json",
        )

        # If output is manually deleted, orchestrator detects output_missing
        out_file.unlink()
        p_missing = plan_task(
            task_id="02_local_variations",
            input_dir=self.task2_in,
            output_dir=self.task2_out,
            suffix=".json",
            engine_hash=eng,
            task_hash=th,
            output_name_fn=lambda n, _rec: solved_output_name(n),
        )
        self.assertEqual([(f.input_path.name, f.reason) for f in p_missing.to_run], [("pack_a.json", "output_missing")])

        # Restore output, archive input -> detects orphan safely without deleting it
        out_file.write_text("{}", encoding="utf-8")
        (self.task2_in / "pack_a.json").unlink()
        p_orphan = plan_task(
            task_id="02_local_variations",
            input_dir=self.task2_in,
            output_dir=self.task2_out,
            suffix=".json",
            engine_hash=eng,
            task_hash=th,
            output_name_fn=lambda n, _rec: solved_output_name(n),
        )
        self.assertEqual(p_orphan.orphan_outputs, ["pack_a_solved.json"])
        self.assertTrue(out_file.exists())

    def test_merge_nodes_preserves_teacher_comments_and_outcomes(self) -> None:
        teacher_tree = [
            {
                "color": "B",
                "x": 3,
                "y": 2,
                "outcome": "right",
                "source": "teacher",
                "comment": "老师手写注解：角部急所",
                "children": [],
            }
        ]
        ai_tree = [
            {
                "color": "B",
                "x": 3,
                "y": 2,
                "outcome": "right",
                "source": "ai",
                "comment": "AI 正解",
                "blackWinrate": 61.2,
                "children": [
                    {"color": "W", "x": 1, "y": 3, "outcome": "right", "source": "ai", "children": []}
                ],
            },
            {
                "color": "B",
                "x": 4,
                "y": 4,
                "outcome": "wrong",
                "source": "ai",
                "comment": "常见错着",
                "children": [],
            },
        ]
        merged = merge_nodes(teacher_tree, ai_tree)
        self.assertEqual(len(merged), 2)
        self.assertEqual(merged[0]["comment"], "老师手写注解：角部急所")
        self.assertEqual(merged[0]["source"], "teacher")
        self.assertEqual(len(merged[0]["children"]), 1)
        self.assertEqual(merged[1]["outcome"], "wrong")

    def test_focus_box_priority_and_ignores_distant_wrong_move(self) -> None:
        # 1) Explicit focusBox strictly restricts allowMoves
        p_explicit = {
            "boardSize": 19,
            "stones": [{"x": 15, "y": 15, "color": "B"}],
            "rightMoves": [{"x": 3, "y": 2}],
            "focusBox": {"minX": 0, "maxX": 2, "minY": 0, "maxY": 2},
        }
        moves_explicit = compute_local_allow_moves(p_explicit, padding=4)
        self.assertEqual(len(moves_explicit), 9)  # 3x3 exact box
        self.assertIn("A19", moves_explicit)
        self.assertIn("C17", moves_explicit)
        self.assertNotIn("D17", moves_explicit)

        # 2) Without focusBox, rightMoves at D17 (3,2) should NOT be dragged down to distant wrongMove D8 (3,11)
        p_auto = {
            "boardSize": 19,
            "stones": [{"x": 2, "y": 2, "color": "W"}, {"x": 3, "y": 11, "color": "B"}],
            "rightMoves": [{"x": 3, "y": 2}],
            "wrongMoves": [{"x": 3, "y": 11}],
        }
        moves_auto = compute_local_allow_moves(p_auto, padding=3)
        self.assertIn("D17", moves_auto)
        self.assertNotIn("D8", moves_auto)
        self.assertEqual(joseki_output_name("taisha.json"), "taisha_joseki.json")

    def test_joseki_pack_appends_suffix_idempotently(self) -> None:
        from expand_local_variations import expand_joseki_pack_file

        class FakeClient:
            def query(self, **_kwargs):
                return {
                    "moveInfos": [
                        {
                            "move": "D17",
                            "winrate": 0.52,
                            "scoreLead": 0.4,
                            "visits": 200,
                            "pv": ["D17", "B16"],
                        }
                    ]
                }

        inp = self.root / "sample.json"
        out = self.root / "sample_joseki.json"
        inp.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "licenseScope": "proprietary",
                    "commercialUse": True,
                    "puzzles": [
                        {
                            "id": "orig-001",
                            "title": "Corner",
                            "boardSize": 19,
                            "toPlay": "B",
                            "objective": "Find the best next move",
                            "stones": [{"x": 2, "y": 2, "color": "W"}],
                        },
                        {
                            "id": "orig-002-joseki",
                            "title": "Already suffixed",
                            "boardSize": 19,
                            "toPlay": "B",
                            "objective": "",
                            "stones": [{"x": 2, "y": 2, "color": "W"}],
                        },
                    ],
                }
            ),
            encoding="utf-8",
        )
        expand_joseki_pack_file(FakeClient(), inp, out, target_depth=2, top_n=1, trick_branches=0)
        saved = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual([p["id"] for p in saved["puzzles"]], ["orig-001-joseki", "orig-002-joseki"])
        self.assertEqual([p["kind"] for p in saved["puzzles"]], ["study", "study"])

    def test_batched_variation_expander_uses_level_batches_and_pv_tail(self) -> None:
        from expand_local_variations import expand_puzzle_variations

        batch_sizes: list[int] = []

        class FakeBatchClient:
            def query_batch(self, reqs):
                batch_sizes.append(len(reqs))
                out = []
                for req in reqs:
                    depth = len(req["moves"])
                    if depth == 0:
                        out.append(
                            {
                                "moveInfos": [
                                    {"move": "D17", "winrate": 0.55, "scoreLead": 1.0, "visits": 100, "pv": ["D17", "B16", "E16", "B15"]},
                                    {"move": "E17", "winrate": 0.54, "scoreLead": 0.8, "visits": 80, "pv": ["E17", "B16", "D17", "B15"]},
                                ]
                            }
                        )
                    elif depth == 1:
                        out.append(
                            {
                                "moveInfos": [
                                    {"move": "B16", "winrate": 0.55, "scoreLead": 1.0, "visits": 100, "pv": ["B16", "E16", "B15"]},
                                    {"move": "C18", "winrate": 0.56, "scoreLead": 1.2, "visits": 90, "pv": ["C18", "E16", "B15"]},
                                ]
                            }
                        )
                    else:
                        out.append(
                            {
                                "moveInfos": [
                                    {"move": "E16", "winrate": 0.55, "scoreLead": 1.0, "visits": 100, "pv": ["E16", "B15", "C15", "D15"]},
                                ]
                            }
                        )
                return out

        puzzle = {
            "boardSize": 19,
            "toPlay": "B",
            "stones": [{"x": 2, "y": 2, "color": "W"}],
            "rightMoves": [{"x": 3, "y": 2}],
        }
        tree = expand_puzzle_variations(
            FakeBatchClient(),
            puzzle,
            max_depth=5,
            solver_right_branches=2,
            opponent_branches=2,
            solver_wrong_branches=0,
        )
        # Exactly 3 level-batches: depth 0 (1), depth 1 (2), depth 2 (4) -> depths 3-4 filled free via PV tail!
        self.assertEqual(batch_sizes, [1, 2, 4])
        self.assertEqual(len(tree), 2)
        # Verify depth reaches 5 via free PV tail (D17 -> B16 -> E16 -> B15 -> C15)
        n = tree[0]
        depth_seen = 1
        while n["children"]:
            n = n["children"][0]
            depth_seen += 1
        self.assertEqual(depth_seen, 5)


if __name__ == "__main__":
    unittest.main()

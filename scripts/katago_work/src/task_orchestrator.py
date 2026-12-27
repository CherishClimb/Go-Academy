"""
Fun with Go Academy — Unified KataGo Multi-Task Orchestrator
============================================================

Runs all registered KataGo tasks under `MyDrive/Fun with Go Academy/katago_work/`:
  _engine/
    model.bin.gz
    analysis.cfg
  01_katago_analysis/      (input/*.sgf  -> output/candidates_*.json)
  02_local_variations/     (input/*.json -> output/*_solved.json)
  03_.../                  (future tasks plug into the exact same pattern)

Smart 3-layer fingerprint invalidation (stored per task in output/.run_manifest.json):
  1. Engine fingerprint  : model filename + size/mtime + analysis.cfg SHA-256
                           -> If changed, ALL active tasks automatically re-run!
  2. Task fingerprint    : task script SHA-256 + task parameter dictionary
                           -> If changed, ONLY that task automatically re-runs!
  3. Input file hash     : SHA-256 of each file in <task>/input/
                           -> If changed (or output missing), ONLY that file runs!

Built-in reliability safeguards:
  - DRY_RUN preview mode before spending GPU quota.
  - Skips downloading/starting KataGo completely when 0 files need work.
  - Copies model.bin.gz from Drive to local Colab scratch (/content/_runtime/)
    for fast I/O, and provisions Linux OpenCL KataGo binary locally.
  - Atomic manifest & JSON writes (.tmp -> os.replace), per-file checkpoints.
  - Single-file error isolation (logged to output/_errors.log; batch continues).
  - Warns about orphan outputs when input files were archived/removed (never auto-deletes).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import os
import shutil
import sys
import types
from pathlib import Path
from typing import Any

SRC_DIR = Path(__file__).resolve().parent
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))


def sha256_file(path: Path, chunk_size: int = 1024 * 1024) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(chunk_size)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def sha256_json(obj: Any) -> str:
    canonical = json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def atomic_write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def compute_engine_fingerprint(
    model_path: Path, cfg_path: Path, katago_version: str = ""
) -> dict[str, Any]:
    """
    Fast, reliable engine fingerprint:
    - Uses model filename + byte size + integer mtime (avoids hashing 100MB+ over Drive every run)
    - Uses exact SHA-256 of analysis.cfg (tiny file)
    - Optional katago binary version string (when available)
    """
    st = model_path.stat()
    payload = {
        "modelName": model_path.name,
        "modelSize": st.st_size,
        "modelMtime": int(st.st_mtime),
        "cfgSha256": sha256_file(cfg_path),
        "katagoVersion": katago_version.strip(),
    }
    return {
        "hash": sha256_json(payload),
        "details": payload,
    }


def compute_task_fingerprint(script_paths: list[Path], params: dict[str, Any]) -> str:
    scripts_info = {
        p.name: (sha256_file(p) if p.exists() else "missing")
        for p in sorted(script_paths, key=lambda x: x.name)
    }
    return sha256_json({"scripts": scripts_info, "params": params})


def load_manifest(manifest_path: Path) -> dict[str, Any]:
    if not manifest_path.exists():
        return {"schemaVersion": 1, "engineHash": None, "taskHash": None, "files": {}}
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("files"), dict):
            return data
    except Exception:
        pass
    return {"schemaVersion": 1, "engineHash": None, "taskHash": None, "files": {}}


def save_manifest(manifest_path: Path, manifest: dict[str, Any]) -> None:
    manifest["updatedAt"] = datetime.now(timezone.utc).isoformat()
    atomic_write_json(manifest_path, manifest)


@dataclass
class FilePlan:
    input_path: Path
    input_hash: str
    output_name: str
    should_run: bool
    reason: str


@dataclass
class TaskPlan:
    task_id: str
    input_dir: Path
    output_dir: Path
    manifest_path: Path
    task_hash: str
    files: list[FilePlan] = field(default_factory=list)
    orphan_outputs: list[str] = field(default_factory=list)

    @property
    def to_run(self) -> list[FilePlan]:
        return [f for f in self.files if f.should_run]

    @property
    def to_skip(self) -> list[FilePlan]:
        return [f for f in self.files if not f.should_run]


def plan_task(
    *,
    task_id: str,
    input_dir: Path,
    output_dir: Path,
    suffix: str,
    engine_hash: str,
    task_hash: str,
    output_name_fn,
    force_rerun: bool = False,
) -> TaskPlan:
    """
    Pure planning step (no KataGo needed): determines exactly which files need to run
    and why ('force', 'engine_changed', 'task_changed', 'new_file', 'input_changed',
    'output_missing', or 'up_to_date').
    """
    input_dir.mkdir(parents=True, exist_ok=True)
    output_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = output_dir / ".run_manifest.json"
    manifest = load_manifest(manifest_path)

    input_files = sorted(
        (
            p
            for p in input_dir.iterdir()
            if p.is_file()
            and not p.name.startswith(".")
            and p.suffix.lower() == suffix.lower()
        ),
        key=lambda p: p.name.lower(),
    )

    plan = TaskPlan(
        task_id=task_id,
        input_dir=input_dir,
        output_dir=output_dir,
        manifest_path=manifest_path,
        task_hash=task_hash,
    )

    recorded_files: dict[str, Any] = manifest.get("files", {})
    expected_outputs: set[str] = set()

    for fpath in input_files:
        ihash = sha256_file(fpath)
        rec = recorded_files.get(fpath.name)
        out_name = output_name_fn(fpath.name, rec)
        if out_name:
            expected_outputs.add(out_name)

        if force_rerun:
            should_run, reason = True, "force_rerun"
        elif not isinstance(rec, dict):
            should_run, reason = True, "new_file"
        elif rec.get("engineHash") != engine_hash:
            should_run, reason = True, "engine_changed"
        elif rec.get("taskHash") != task_hash:
            should_run, reason = True, "task_changed"
        elif rec.get("inputHash") != ihash:
            should_run, reason = True, "input_changed"
        elif out_name and not (output_dir / out_name).exists():
            should_run, reason = True, "output_missing"
        else:
            should_run, reason = False, "up_to_date"

        plan.files.append(
            FilePlan(
                input_path=fpath,
                input_hash=ihash,
                output_name=out_name,
                should_run=should_run,
                reason=reason,
            )
        )

    # Detect orphan outputs from previously processed files that were removed/archived
    active_input_names = {p.name for p in input_files}
    history_dir = input_dir / "history"
    for rec_input_name, rec in recorded_files.items():
        if rec_input_name not in active_input_names and isinstance(rec, dict):
            if (history_dir / rec_input_name).is_file():
                continue
            old_out = rec.get("outputFile")
            if (
                old_out
                and old_out not in expected_outputs
                and (output_dir / old_out).exists()
            ):
                plan.orphan_outputs.append(old_out)

    return plan


def record_file_success(
    manifest_path: Path,
    *,
    engine_hash: str,
    task_hash: str,
    input_name: str,
    input_hash: str,
    output_file: str,
    extra: dict[str, Any] | None = None,
) -> None:
    manifest = load_manifest(manifest_path)
    manifest["engineHash"] = engine_hash
    manifest["taskHash"] = task_hash
    entry: dict[str, Any] = {
        "inputHash": input_hash,
        "engineHash": engine_hash,
        "taskHash": task_hash,
        "outputFile": output_file,
        "completedAt": datetime.now(timezone.utc).isoformat(),
    }
    if extra:
        entry.update(extra)
    manifest["files"][input_name] = entry
    save_manifest(manifest_path, manifest)


def append_error_log(output_dir: Path, input_name: str, error_msg: str) -> None:
    log_path = output_dir / "_errors.log"
    ts = datetime.now(timezone.utc).isoformat()
    with log_path.open("a", encoding="utf-8") as f:
        f.write(f"[{ts}] {input_name}: {error_msg}\n")


def move_to_input_history(input_path: Path) -> Path | None:
    """Move a successfully processed input file into `<task>/input/history/`."""
    if not input_path.exists() or not input_path.is_file():
        return None
    history_dir = input_path.parent / "history"
    history_dir.mkdir(parents=True, exist_ok=True)
    dest = history_dir / input_path.name
    try:
        if dest.exists():
            dest.unlink()
        shutil.move(str(input_path), str(dest))
        return dest
    except Exception as exc:
        print(f"  ⚠️ Could not move {input_path.name} to history/: {exc}", flush=True)
        return None


def restore_opencl_tuning_cache(base_dir: Path) -> int:
    """Restore cached KataGo OpenCL GPU tuning files from Drive _engine/opencltuning/."""
    drive_tune = base_dir / "_engine" / "opencltuning"
    if not drive_tune.exists():
        return 0
    local_tune = Path.home() / ".katago" / "opencltuning"
    local_tune.mkdir(parents=True, exist_ok=True)
    copied = 0
    for f in drive_tune.glob("*.txt"):
        dst = local_tune / f.name
        if not dst.exists() or dst.stat().st_size != f.stat().st_size:
            shutil.copy2(f, dst)
            copied += 1
    if copied:
        print(
            f"⚡ Restored {copied} OpenCL GPU tuning file(s) from _engine/opencltuning/ (skipping ~10 min tuning!)",
            flush=True,
        )
    return copied


def save_opencl_tuning_cache(base_dir: Path) -> int:
    """Persist KataGo OpenCL GPU tuning files back to Drive _engine/opencltuning/ for instant future runs."""
    local_tune = Path.home() / ".katago" / "opencltuning"
    if not local_tune.exists():
        return 0
    drive_tune = base_dir / "_engine" / "opencltuning"
    drive_tune.mkdir(parents=True, exist_ok=True)
    saved = 0
    for f in local_tune.glob("*.txt"):
        dst = drive_tune / f.name
        if not dst.exists() or dst.stat().st_size != f.stat().st_size:
            shutil.copy2(f, dst)
            saved += 1
    if saved:
        print(
            f"💾 Saved {saved} OpenCL GPU tuning file(s) to _engine/opencltuning/ (next Colab startup will take ~2s!)",
            flush=True,
        )
    return saved


def stage_engine_locally(
    model_path: Path, cfg_path: Path, runtime_dir: Path = Path("/content/_runtime")
) -> tuple[Path, Path]:
    """Copy model.bin.gz and analysis.cfg from Drive to fast local Colab SSD if needed."""
    runtime_dir.mkdir(parents=True, exist_ok=True)
    local_model = runtime_dir / model_path.name
    local_cfg = runtime_dir / cfg_path.name

    src_st = model_path.stat()
    if (
        not local_model.exists()
        or local_model.stat().st_size != src_st.st_size
        or int(local_model.stat().st_mtime) != int(src_st.st_mtime)
    ):
        print(f"Staging model to local disk ({src_st.st_size / (1024 * 1024):.1f} MB)...", flush=True)
        shutil.copy2(model_path, local_model)
    shutil.copy2(cfg_path, local_cfg)
    return local_model, local_cfg


def resolve_engine_files(base_dir: Path) -> tuple[Path, Path]:
    """Find model.bin.gz and analysis.cfg in _engine/ (with fallback to base_dir root)."""
    engine_dir = base_dir / "_engine"
    model_candidates = sorted(engine_dir.glob("*.bin.gz")) if engine_dir.exists() else []
    if model_candidates:
        model_path = model_candidates[0]
    else:
        legacy_models = sorted(base_dir.glob("*.bin.gz"))
        if not legacy_models:
            raise FileNotFoundError(
                f"No .bin.gz KataGo model found in {engine_dir} or {base_dir}"
            )
        model_path = legacy_models[0]

    cfg_path = engine_dir / "analysis.cfg"
    if not cfg_path.exists():
        cfg_path = base_dir / "analysis.cfg"
    if not cfg_path.exists():
        raise FileNotFoundError(
            f"analysis.cfg not found in {engine_dir} or {base_dir}"
        )
    return model_path, cfg_path


def run_all_tasks(
    *,
    base_dir: Path,
    run_01_miner: bool = True,
    run_02_variations: bool = True,
    run_03_joseki: bool = True,
    dry_run: bool = False,
    force_rerun: bool = False,
    katago_bin: Path = Path("/content/katago_bin/katago"),
    miner_params: dict[str, Any] | None = None,
    variation_params: dict[str, Any] | None = None,
    joseki_params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Main orchestrator entry point called by run_katago_work.ipynb.
    Returns a structured summary dict with counts across all tasks.
    """
    from expand_local_variations import (
        LocalVariationKataGoClient,
        expand_joseki_pack_file,
        expand_pack_file,
        joseki_output_name,
        solved_output_name,
    )
    from katago_runner import ensure_katago_binary
    from run_batch import run_miner_files

    model_path, cfg_path = resolve_engine_files(base_dir)

    # Ensure standard folders exist cleanly
    for folder in (
        base_dir / "_engine",
        base_dir / "01_katago_analysis" / "input",
        base_dir / "01_katago_analysis" / "output",
        base_dir / "01_katago_analysis" / "archive",
        base_dir / "02_local_variations" / "input",
        base_dir / "02_local_variations" / "output",
        base_dir / "02_local_variations" / "archive",
        base_dir / "03_joseki_lecture" / "input",
        base_dir / "03_joseki_lecture" / "output",
        base_dir / "03_joseki_lecture" / "archive",
    ):
        folder.mkdir(parents=True, exist_ok=True)

    # Compute engine fingerprint (binary version checked if already staged; otherwise model + cfg)
    engine_fp = compute_engine_fingerprint(model_path, cfg_path)
    engine_hash = engine_fp["hash"]

    m_params = {
        "max_games": 0,
        "level_mode": "high_dan_pro",
        "fast_visits": 25,
        "visits": 100,
        "skip_garbage_time": True,
        "top_gap": 0.10,
        "drop": 0.10,
        "min_score": 3.0,
        "min_move_gap": 5,
        "max_per_game": 8,
        "pv_len": 20,
        "close_gap": 0.03,
        "max_right_moves": 3,
        **(miner_params or {}),
    }
    v_params = {
        "visits": 150,
        "max_depth": 6,
        "box_padding": 3,
        "right_branches": 2,
        "wrong_branches": 2,
        "opponent_branches": 3,
        "right_score_tol": 1.8,
        "wrong_score_drop": 2.5,
        "opponent_score_tol": 2.0,
        "max_nodes": 120,
        **(variation_params or {}),
    }
    j_params = {
        "visits": 400,
        "top_n": 5,
        "target_depth": 12,
        "box_padding": 4,
        "score_tol": 2.5,
        "trick_branches": 2,
        "trick_score_drop": 2.5,
        "max_nodes": 150,
        **(joseki_params or {}),
    }

    plans: list[TaskPlan] = []

    if run_01_miner:
        task01_hash = compute_task_fingerprint(
            [SRC_DIR / "run_batch.py", SRC_DIR / "puzzle_miner.py", SRC_DIR / "sgf_parser.py"],
            {k: v for k, v in m_params.items() if k != "max_games"},
        )
        plan01 = plan_task(
            task_id="01_katago_analysis",
            input_dir=base_dir / "01_katago_analysis" / "input",
            output_dir=base_dir / "01_katago_analysis" / "output",
            suffix=".sgf",
            engine_hash=engine_hash,
            task_hash=task01_hash,
            output_name_fn=lambda _name, rec: (rec.get("outputFile", "") if isinstance(rec, dict) else ""),
            force_rerun=force_rerun,
        )
        plans.append(plan01)

    if run_02_variations:
        task02_hash = compute_task_fingerprint(
            [SRC_DIR / "expand_local_variations.py"],
            v_params,
        )
        plan02 = plan_task(
            task_id="02_local_variations",
            input_dir=base_dir / "02_local_variations" / "input",
            output_dir=base_dir / "02_local_variations" / "output",
            suffix=".json",
            engine_hash=engine_hash,
            task_hash=task02_hash,
            output_name_fn=lambda name, _rec: solved_output_name(name),
            force_rerun=force_rerun,
        )
        plans.append(plan02)

    if run_03_joseki:
        task03_hash = compute_task_fingerprint(
            [SRC_DIR / "expand_local_variations.py"],
            {"mode": "joseki_top5", **j_params},
        )
        plan03 = plan_task(
            task_id="03_joseki_lecture",
            input_dir=base_dir / "03_joseki_lecture" / "input",
            output_dir=base_dir / "03_joseki_lecture" / "output",
            suffix=".json",
            engine_hash=engine_hash,
            task_hash=task03_hash,
            output_name_fn=lambda name, _rec: joseki_output_name(name),
            force_rerun=force_rerun,
        )
        plans.append(plan03)

    print("============================================================", flush=True)
    print("Fun with Go Academy — KataGo Multi-Task Runner", flush=True)
    print(f"Base dir    : {base_dir}", flush=True)
    print(f"Model       : {model_path.name} ({model_path.stat().st_size / (1024 * 1024):.1f} MB)", flush=True)
    print(f"Config      : {cfg_path.name}", flush=True)
    print(f"Engine hash : {engine_hash[:12]}", flush=True)
    print(f"Mode        : {'DRY RUN (preview only)' if dry_run else 'LIVE EXECUTION'}", flush=True)
    print("============================================================\n", flush=True)

    total_pending = 0
    for plan in plans:
        total_pending += len(plan.to_run)
        print(
            f"[{plan.task_id}] total={len(plan.files)} | to_run={len(plan.to_run)} | skip={len(plan.to_skip)}",
            flush=True,
        )
        for fp in plan.to_run:
            print(f"  ▶ RUN  {fp.input_path.name}  ({fp.reason})", flush=True)
        for fp in plan.to_skip:
            print(f"  ⏭ SKIP {fp.input_path.name}  (up to date)", flush=True)
        for orphan in plan.orphan_outputs:
            print(
                f"  ⚠️  Orphan output in {plan.output_dir.name}/ (input archived/removed, kept safely): {orphan}",
                flush=True,
            )
        print("", flush=True)

    summary: dict[str, Any] = {
        "engineHash": engine_hash,
        "dryRun": dry_run,
        "tasks": {},
    }

    if dry_run:
        print("DRY_RUN = True -> No GPU compute was started. Set DRY_RUN = False to execute.", flush=True)
        return summary

    if total_pending == 0:
        print("All active tasks are already up to date with the current engine & inputs! Nothing to run.", flush=True)
        return summary

    # Only provision binary & stage model when there is actual work to do!
    restore_opencl_tuning_cache(base_dir)
    local_model, local_cfg = stage_engine_locally(model_path, cfg_path)
    resolved_bin = ensure_katago_binary(katago_bin)

    try:
      for plan in plans:
        succeeded = 0
        failed = 0
        skipped = len(plan.to_skip)

        if not plan.to_run:
            summary["tasks"][plan.task_id] = {
                "succeeded": 0,
                "skipped": skipped,
                "failed": 0,
            }
            continue

        print(f"\n==================== Running {plan.task_id} ====================", flush=True)

        if plan.task_id == "01_katago_analysis":
            max_g = int(m_params.get("max_games", 0))
            run_items = plan.to_run if max_g <= 0 else plan.to_run[:max_g]
            fp_by_name = {fp.input_path.name: fp for fp in run_items}

            miner_ns = types.SimpleNamespace(
                level_mode=m_params["level_mode"],
                fast_visits=int(m_params["fast_visits"]),
                visits=int(m_params["visits"]),
                no_skip_garbage=not bool(m_params["skip_garbage_time"]),
                top_gap=float(m_params["top_gap"]),
                drop=float(m_params["drop"]),
                min_score=float(m_params["min_score"]),
                min_move_gap=int(m_params["min_move_gap"]),
                max_per_game=int(m_params["max_per_game"]),
                pv_len=int(m_params["pv_len"]),
                close_gap=float(m_params["close_gap"]),
                max_right_moves=int(m_params["max_right_moves"]),
            )

            def _on_miner_ok(sgf_path: Path, batch_out: Path, cand_count: int) -> None:
                fp_item = fp_by_name[sgf_path.name]
                record_file_success(
                    plan.manifest_path,
                    engine_hash=engine_hash,
                    task_hash=plan.task_hash,
                    input_name=sgf_path.name,
                    input_hash=fp_item.input_hash,
                    output_file=batch_out.name,
                    extra={"candidates": cand_count},
                )
                moved = move_to_input_history(sgf_path)
                if moved is not None:
                    print(f"  📦 Moved {sgf_path.name} -> input/history/", flush=True)

            def _on_miner_err(sgf_path: Path, err_msg: str) -> None:
                append_error_log(plan.output_dir, sgf_path.name, err_msg)

            _, ok_names, err_list = run_miner_files(
                sgf_files=[fp.input_path for fp in run_items],
                output_dir=plan.output_dir,
                model_path=local_model,
                cfg_path=local_cfg,
                katago_bin=resolved_bin,
                args=miner_ns,
                on_game_success=_on_miner_ok,
                on_game_error=_on_miner_err,
            )
            succeeded = len(ok_names)
            failed = len(err_list)

        elif plan.task_id == "02_local_variations":
            with LocalVariationKataGoClient(resolved_bin, local_model, local_cfg) as client:
                for idx, fp in enumerate(plan.to_run, start=1):
                    out_path = plan.output_dir / fp.output_name
                    print(
                        f"\n[{idx}/{len(plan.to_run)}] Task 02: {fp.input_path.name} -> {fp.output_name} ({fp.reason})",
                        flush=True,
                    )
                    try:
                        puzzle_count = expand_pack_file(
                            client,
                            fp.input_path,
                            out_path,
                            visits=int(v_params["visits"]),
                            max_depth=int(v_params["max_depth"]),
                            box_padding=int(v_params["box_padding"]),
                            solver_right_branches=int(v_params["right_branches"]),
                            solver_wrong_branches=int(v_params["wrong_branches"]),
                            opponent_branches=int(v_params["opponent_branches"]),
                            right_score_tol=float(v_params["right_score_tol"]),
                            wrong_score_drop=float(v_params["wrong_score_drop"]),
                            opponent_score_tol=float(v_params["opponent_score_tol"]),
                            max_nodes=int(v_params["max_nodes"]),
                        )
                        record_file_success(
                            plan.manifest_path,
                            engine_hash=engine_hash,
                            task_hash=plan.task_hash,
                            input_name=fp.input_path.name,
                            input_hash=fp.input_hash,
                            output_file=fp.output_name,
                            extra={"puzzles": puzzle_count},
                        )
                        moved = move_to_input_history(fp.input_path)
                        if moved is not None:
                            print(f"  📦 Moved {fp.input_path.name} -> input/history/", flush=True)
                        succeeded += 1
                    except Exception as exc:
                        failed += 1
                        append_error_log(plan.output_dir, fp.input_path.name, str(exc))
                        print(f"  ❌ Failed on {fp.input_path.name}: {exc}", flush=True)

        elif plan.task_id == "03_joseki_lecture":
            with LocalVariationKataGoClient(resolved_bin, local_model, local_cfg) as client:
                for idx, fp in enumerate(plan.to_run, start=1):
                    out_path = plan.output_dir / fp.output_name
                    print(
                        f"\n[{idx}/{len(plan.to_run)}] Task 03 (Top-{j_params['top_n']} Joseki): "
                        f"{fp.input_path.name} -> {fp.output_name} ({fp.reason})",
                        flush=True,
                    )
                    try:
                        puzzle_count = expand_joseki_pack_file(
                            client,
                            fp.input_path,
                            out_path,
                            visits=int(j_params["visits"]),
                            top_n=int(j_params["top_n"]),
                            target_depth=int(j_params["target_depth"]),
                            box_padding=int(j_params["box_padding"]),
                            score_tol=float(j_params["score_tol"]),
                            trick_branches=int(j_params["trick_branches"]),
                            trick_score_drop=float(j_params["trick_score_drop"]),
                            max_nodes=int(j_params["max_nodes"]),
                        )
                        record_file_success(
                            plan.manifest_path,
                            engine_hash=engine_hash,
                            task_hash=plan.task_hash,
                            input_name=fp.input_path.name,
                            input_hash=fp.input_hash,
                            output_file=fp.output_name,
                            extra={"puzzles": puzzle_count},
                        )
                        moved = move_to_input_history(fp.input_path)
                        if moved is not None:
                            print(f"  📦 Moved {fp.input_path.name} -> input/history/", flush=True)
                        succeeded += 1
                    except Exception as exc:
                        failed += 1
                        append_error_log(plan.output_dir, fp.input_path.name, str(exc))
                        print(f"  ❌ Failed on {fp.input_path.name}: {exc}", flush=True)

        summary["tasks"][plan.task_id] = {
            "succeeded": succeeded,
            "skipped": skipped,
            "failed": failed,
        }
    finally:
        save_opencl_tuning_cache(base_dir)

    print("\n============================================================", flush=True)
    print("FINAL SUMMARY", flush=True)
    for tid, counts in summary["tasks"].items():
        print(
            f"  {tid}: ✅ {counts['succeeded']} succeeded | ⏭ {counts['skipped']} skipped | ❌ {counts['failed']} failed",
            flush=True,
        )
    print("============================================================", flush=True)
    return summary

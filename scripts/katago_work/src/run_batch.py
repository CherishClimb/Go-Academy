"""CLI entry point for two-pass KataGo puzzle mining inside katago_work.

Backward-compatible with legacy katago_work layout AND supports explicit path
overrides (--sgf-dir, --output-dir, --model, --config, --files) when driven
by task_orchestrator.py under the multi-task directory layout:
  katago_work/
    _engine/{model.bin.gz, analysis.cfg}
    01_katago_analysis/{input, output, archive}
"""

import argparse
import json
import re
import sys
import time
from pathlib import Path

SRC_DIR = Path(__file__).resolve().parent
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from katago_runner import KataGoAnalysisEngine, ensure_katago_binary
from puzzle_miner import (
    CandidateStore,
    extract_game_candidates,
    next_batch_output_path,
    select_candidate_move_indices,
)
from sgf_parser import parse_sgf_file


LEVEL_PRESETS: dict[str, dict[str, float]] = {
    "amateur_low": {"top_gap": 0.10, "drop": 0.10, "min_score": 3.0},
    "high_dan_pro": {"top_gap": 0.06, "drop": 0.06, "min_score": 1.5},
}


def resolve_game_thresholds(game: dict, args: argparse.Namespace) -> tuple[float, float, float, str]:
    """Return (top_gap, drop, min_score, tier_label) according to --level-mode and SGF BR/WR."""
    if args.level_mode == "custom":
        return args.top_gap, args.drop, args.min_score, "custom"
    tier = game.get("detectedTier", "amateur_low") if args.level_mode == "auto" else args.level_mode
    preset = LEVEL_PRESETS[tier]
    return preset["top_gap"], preset["drop"], preset["min_score"], tier


def resolve_default_paths(base_dir: Path) -> tuple[Path, Path, Path, Path]:
    """Prefer new multi-task layout (_engine + 01_katago_analysis), fallback to legacy."""
    new_sgf = base_dir / "01_katago_analysis" / "input"
    sgf_dir = new_sgf if new_sgf.exists() else (base_dir / "input" / "sgf")

    new_out = base_dir / "01_katago_analysis" / "output"
    output_dir = new_out if (base_dir / "01_katago_analysis").exists() else (base_dir / "output")

    new_model = base_dir / "_engine" / "model.bin.gz"
    model_path = new_model if new_model.exists() else (base_dir / "model.bin.gz")

    new_cfg = base_dir / "_engine" / "analysis.cfg"
    cfg_path = new_cfg if new_cfg.exists() else (base_dir / "analysis.cfg")

    return sgf_dir, output_dir, model_path, cfg_path


def parse_args() -> argparse.Namespace:
    default_base = SRC_DIR.parent
    parser = argparse.ArgumentParser(description="Mine full-board Go puzzles from raw .sgf files.")
    parser.add_argument(
        "--base-dir",
        type=Path,
        default=default_base,
        help="Path to katago_work directory (auto-detected from script location).",
    )
    parser.add_argument("--sgf-dir", type=Path, default=None, help="Override SGF input directory.")
    parser.add_argument("--output-dir", type=Path, default=None, help="Override output directory.")
    parser.add_argument("--model", type=Path, default=None, help="Override KataGo model.bin.gz path.")
    parser.add_argument("--config", type=Path, default=None, help="Override KataGo analysis.cfg path.")
    parser.add_argument(
        "--files",
        nargs="*",
        default=None,
        help="Optional explicit list of SGF filenames inside --sgf-dir to process.",
    )
    parser.add_argument(
        "--katago-bin",
        type=Path,
        default=Path("/content/katago_bin/katago"),
        help="Local path to KataGo binary (auto-downloaded if missing).",
    )
    parser.add_argument(
        "--max-games",
        type=int,
        default=0,
        help="Max unprocessed SGF files to analyze this run (0 = all pending games).",
    )
    parser.add_argument(
        "--fast-visits",
        type=int,
        default=25,
        help="Pass-1 fast scan visits (0 = disable two-pass and run single-pass at --visits).",
    )
    parser.add_argument(
        "--visits",
        type=int,
        default=100,
        help="Pass-2 deep analysis visits on candidate turns (default 100).",
    )
    parser.add_argument(
        "--level-mode",
        choices=["auto", "amateur_low", "high_dan_pro", "custom"],
        default="auto",
        help=(
            "Threshold preset by player strength: "
            "'auto' detects SGF BR/WR (20k-1d -> 10%%/3.0pt, 2d+/Pro -> 6%%/1.5pt), "
            "'amateur_low' forces 10%%/3.0pt, 'high_dan_pro' forces 6%%/1.5pt, "
            "'custom' uses --top-gap / --drop / --min-score."
        ),
    )
    parser.add_argument("--top-gap", type=float, default=0.10, help="妙手 threshold in custom mode (default 0.10).")
    parser.add_argument("--drop", type=float, default=0.10, help="恶手 threshold in custom mode (default 0.10).")
    parser.add_argument(
        "--min-score",
        type=float,
        default=3.0,
        help="Minimum score impact in points in custom mode (default 3.0).",
    )
    parser.add_argument(
        "--min-move-gap",
        type=int,
        default=5,
        help="Minimum move spacing between two kept puzzles from the same game (default 5).",
    )
    parser.add_argument(
        "--max-per-game",
        type=int,
        default=8,
        help="Maximum curated puzzles kept per game (default 8; 0 = unlimited).",
    )
    parser.add_argument("--pv-len", type=int, default=20, help="Short PV length (default 20).")
    parser.add_argument(
        "--close-gap",
        type=float,
        default=0.03,
        help="Max winrate gap from top1 to include as close rightMove (default 0.03).",
    )
    parser.add_argument(
        "--max-right-moves",
        type=int,
        default=3,
        help="Max number of close rightMoves to export (default 3).",
    )
    parser.add_argument(
        "--no-skip-garbage",
        action="store_true",
        help="Analyze entire game even after move 100 when one side is >= 95% decisively winning.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Re-analyze SGF files even if already recorded in processed_sgfs.json.",
    )
    return parser.parse_args()


def to_original_game_key(filename: str) -> str:
    base = Path(filename).name.strip().lower()
    if base.endswith(".sgf"):
        base = base[:-4]
    cleaned = re.sub(r"[/#?\\]+", "_", base).strip()
    return cleaned or "unknown_game"


_IGNORED_PLAYER_NAMES = {"", "black", "white", "unknown", "?", "b", "w"}


def _extract_sgf_prop(raw_sgf: str, prop: str) -> str:
    m = re.search(rf"(?<![A-Z]){prop}\[((?:\\.|[^\]])*)\]", raw_sgf)
    if not m:
        return ""
    val = m.group(1).replace("\\]", "]").replace("\\\\", "\\").strip()
    return re.sub(r"\s+", " ", val)


def extract_sgf_game_metadata(raw_sgf: str, game: dict) -> dict:
    """Extract clean playerTags, gameEvent, gameDate, and optional pro sourceCategory from SGF header."""
    pb = (game.get("blackName") or _extract_sgf_prop(raw_sgf, "PB")).strip()
    pw = (game.get("whiteName") or _extract_sgf_prop(raw_sgf, "PW")).strip()
    ev = _extract_sgf_prop(raw_sgf, "EV") or _extract_sgf_prop(raw_sgf, "GN")
    dt = _extract_sgf_prop(raw_sgf, "DT")
    br = (game.get("blackRank") or _extract_sgf_prop(raw_sgf, "BR")).strip().lower()
    wr = (game.get("whiteRank") or _extract_sgf_prop(raw_sgf, "WR")).strip().lower()

    players: list[str] = []
    for name in (pb, pw):
        if name and name.lower() not in _IGNORED_PLAYER_NAMES and name not in players:
            players.append(name)

    is_pro = bool(
        re.search(r"(^|\b)[1-9]\s*p(\b|$)|pro|段", br)
        or re.search(r"(^|\b)[1-9]\s*p(\b|$)|pro|段", wr)
        or any(
            kw in (pb + " " + pw).lower()
            for kw in ("alphago", "master", "leela", "katago")
        )
    )

    meta: dict = {}
    if players:
        meta["playerTags"] = players
    if ev:
        meta["gameEvent"] = ev
    if dt:
        meta["gameDate"] = dt
    if is_pro:
        meta["sourceCategory"] = "pro"
    return meta


def write_original_games_bundle(
    output_path: Path,
    games_bundle: list[dict],
) -> Path | None:
    """Write companion original_games_<timestamp>.json next to candidates_<timestamp>.json."""
    if not games_bundle:
        return None
    name = output_path.name
    if name.startswith("candidates"):
        bundle_name = "original_games" + name[len("candidates"):]
    else:
        bundle_name = f"original_games_{output_path.stem}.json"
    bundle_path = output_path.parent / bundle_name
    payload = {
        "schemaVersion": 1,
        "games": games_bundle,
    }
    tmp = bundle_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(bundle_path)
    return bundle_path


def run_miner_files(
    *,
    sgf_files: list[Path],
    output_dir: Path,
    model_path: Path,
    cfg_path: Path,
    katago_bin: Path,
    args: argparse.Namespace,
    on_game_success=None,
    on_game_error=None,
) -> tuple[Path | None, list[str], list[tuple[str, str]]]:
    """Run puzzle mining on an explicit list of SGF files, invoking callbacks per game."""
    if not sgf_files:
        return None, [], []

    output_dir.mkdir(parents=True, exist_ok=True)
    output_path = next_batch_output_path(output_dir)
    processed_log = output_dir / "processed_sgfs.json"
    legacy_candidates = output_dir / "candidates.json"
    store = CandidateStore(output_path, processed_log, legacy_candidates_path=legacy_candidates)

    skip_garbage = not args.no_skip_garbage
    two_pass = args.fast_visits > 0 and args.fast_visits < args.visits
    resolved_bin = ensure_katago_binary(katago_bin)

    batch_added: list[dict] = []
    original_games_bundle: list[dict] = []
    succeeded_names: list[str] = []
    failed_games: list[tuple[str, str]] = []

    with KataGoAnalysisEngine(resolved_bin, model_path, cfg_path) as engine:
        print(f"Using model : {model_path}", flush=True)
        print(f"Using config: {cfg_path} (reportAnalysisWinratesAs = {engine.wr_mode})", flush=True)
        print(f"Batch output: {output_path.name}", flush=True)

        for g_idx, sgf_path in enumerate(sgf_files, start=1):
            t_game = time.time()
            try:
                game = parse_sgf_file(sgf_path)
                cutoff_start = 120 if len(game["initialStones"]) >= 2 else 100
                top_gap_th, drop_th, min_score_th, tier_label = resolve_game_thresholds(game, args)
                rank_info = (
                    f"B:{game['blackRank'] or '?'} vs W:{game['whiteRank'] or '?'}"
                    if (game.get("blackRank") or game.get("whiteRank"))
                    else "unranked"
                )
                engine.ensure_alive()

                print(
                    f"\n[{g_idx}/{len(sgf_files)}] Analyzing {game['sourceGame']} "
                    f"({len(game['moves'])} moves, {game['boardSize']}x{game['boardSize']}, "
                    f"ranks={rank_info} -> tier={tier_label} [{drop_th * 100:.0f}% / {min_score_th:.1f}pt]) ...",
                    flush=True,
                )

                if two_pass:
                    fast_results = engine.fast_scan_game(
                        game=game,
                        query_prefix=f"g{g_idx}_p1",
                        fast_visits=args.fast_visits,
                        chunk_size=30,
                        skip_garbage_time=skip_garbage,
                        decided_winrate=0.95,
                        decided_streak=10,
                        min_cutoff_move=cutoff_start,
                    )
                    cand_indices = select_candidate_move_indices(
                        game=game,
                        fast_results=fast_results,
                        wr_mode=engine.wr_mode,
                        top_gap_threshold=top_gap_th,
                        drop_threshold=drop_th,
                        min_score_impact=min_score_th,
                        skip_garbage_time=skip_garbage,
                        decided_winrate=0.95,
                        min_cutoff_move=cutoff_start,
                    )
                    if not cand_indices:
                        turn_results = {}
                        print("  [Pass 2] 0 suspicious moves found in Pass 1.", flush=True)
                    else:
                        deep_turns = sorted({t for idx in cand_indices for t in (idx, idx + 1)})
                        print(
                            f"  [Pass 2 @ {args.visits}v] Refining {len(cand_indices)} candidate moves "
                            f"({len(deep_turns)} positions)...",
                            flush=True,
                        )
                        turn_results = engine.analyze_turns(
                            game=game,
                            query_id=f"g{g_idx}_p2",
                            turns=deep_turns,
                            max_visits=args.visits,
                            label="Pass 2",
                            report_every=10,
                        )
                else:
                    turn_results = engine.analyze_game(game, query_id=f"g{g_idx}", max_visits=args.visits)

                game_cands = extract_game_candidates(
                    game=game,
                    turn_results=turn_results,
                    wr_mode=engine.wr_mode,
                    top_gap_threshold=top_gap_th,
                    drop_threshold=drop_th,
                    min_score_impact=min_score_th,
                    min_move_gap=args.min_move_gap,
                    max_per_game=args.max_per_game,
                    pv_length=args.pv_len,
                    close_gap_threshold=args.close_gap,
                    max_right_moves=args.max_right_moves,
                    skip_garbage_time=skip_garbage,
                    decided_winrate=0.95,
                    min_cutoff_move=cutoff_start,
                )
                try:
                    raw_sgf_text = sgf_path.read_text(encoding="utf-8-sig", errors="replace")
                except Exception:
                    raw_sgf_text = sgf_path.read_text(encoding="latin-1", errors="replace")
                sgf_meta = extract_sgf_game_metadata(raw_sgf_text, game)
                if sgf_meta:
                    for cand in game_cands:
                        for mk, mv in sgf_meta.items():
                            cand.setdefault(mk, mv)
                store.save_game(game["sourceGame"], game_cands)
                batch_added.extend(game_cands)
                original_games_bundle.append(
                    {
                        "fileName": game["sourceGame"],
                        "gameKey": to_original_game_key(game["sourceGame"]),
                        "boardSize": game["boardSize"],
                        "blackName": game.get("blackName", ""),
                        "whiteName": game.get("whiteName", ""),
                        "result": game.get("result", ""),
                        "sgf": raw_sgf_text,
                    }
                )
                write_original_games_bundle(output_path, original_games_bundle)
                succeeded_names.append(sgf_path.name)
                if on_game_success is not None:
                    on_game_success(sgf_path, output_path, len(game_cands))
                print(
                    f"  -> Kept {len(game_cands)} high-value candidates in {game['sourceGame']} "
                    f"in {time.time() - t_game:.1f}s (checkpoint saved)",
                    flush=True,
                )
            except Exception as exc:
                failed_games.append((sgf_path.name, str(exc)))
                if on_game_error is not None:
                    on_game_error(sgf_path, str(exc))
                print(f"  !! Skipping {sgf_path.name} due to error: {exc}", flush=True)

    brilliant_new = sum("妙手" in c["aiHighlight"] for c in batch_added)
    blunder_new = sum("恶手" in c["aiHighlight"] for c in batch_added)
    print("\n==============================================", flush=True)
    print(f"Miner batch saved: {len(batch_added)} candidates (妙手: {brilliant_new} | 恶手: {blunder_new})", flush=True)
    print(f"Total processed  : {len(store.processed_games)} games tracked in processed_sgfs.json", flush=True)
    if failed_games:
        print(f"Failed/skipped   : {len(failed_games)} game(s): {[name for name, _ in failed_games]}", flush=True)
    bundle_path = write_original_games_bundle(output_path, original_games_bundle)
    print(f"Output file      : {output_path}", flush=True)
    if bundle_path is not None:
        print(f"Original games   : {bundle_path} ({len(original_games_bundle)} SGFs)", flush=True)
    print("==============================================", flush=True)
    return output_path, succeeded_names, failed_games


def main() -> int:
    args = parse_args()
    default_sgf, default_out, default_model, default_cfg = resolve_default_paths(args.base_dir)
    sgf_dir = args.sgf_dir or default_sgf
    output_dir = args.output_dir or default_out
    model_path = args.model or default_model
    cfg_path = args.config or default_cfg

    if not model_path.exists():
        raise FileNotFoundError(f"Model not found: {model_path}")
    if not cfg_path.exists():
        raise FileNotFoundError(f"Config not found: {cfg_path}")
    sgf_dir.mkdir(parents=True, exist_ok=True)
    output_dir.mkdir(parents=True, exist_ok=True)

    if args.files:
        pending_sgfs = [sgf_dir / name for name in args.files if (sgf_dir / name).is_file()]
    else:
        store = CandidateStore(
            next_batch_output_path(output_dir),
            output_dir / "processed_sgfs.json",
            legacy_candidates_path=output_dir / "candidates.json",
        )
        all_sgfs = sorted(
            (p for p in sgf_dir.iterdir() if p.is_file() and not p.name.startswith(".") and p.suffix.lower() == ".sgf"),
            key=lambda p: p.name.lower(),
        )
        pending_sgfs = all_sgfs if args.force else [p for p in all_sgfs if p.name not in store.processed_games]

    if not pending_sgfs:
        print("\nNo new .sgf files to process.", flush=True)
        return 0

    batch_files = pending_sgfs if args.max_games <= 0 else pending_sgfs[: args.max_games]
    _, _, failed_games = run_miner_files(
        sgf_files=batch_files,
        output_dir=output_dir,
        model_path=model_path,
        cfg_path=cfg_path,
        katago_bin=args.katago_bin,
        args=args,
    )
    return 0 if (not failed_games or len(failed_games) < len(batch_files)) else 1


if __name__ == "__main__":
    raise SystemExit(main())

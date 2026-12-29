"""
Benchmark script that runs the EXACT production `PersistentKataGoScorer` (b10c128 Eigen CPU)
on the 10 messiest real 19x19 games where local Monte Carlo scoring struggled most!
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

from scorer import PersistentKataGoScorer


def score_from_ownership(
    board: list[list[str | None]],
    dead_stones: list[str],
    ownership: list[list[float]],
    ruleset: str,
    komi: float,
    black_captures: int,
    white_captures: int,
) -> tuple[str, float, int]:
    size = len(board)
    dead_set = set(dead_stones)
    black_stones = 0
    white_stones = 0
    dead_b = 0
    dead_w = 0

    work: list[list[str | None]] = [[None] * size for _ in range(size)]
    for y in range(size):
        for x in range(size):
            c = board[y][x]
            if not c:
                continue
            if f"{x},{y}" in dead_set:
                if c == "B":
                    dead_b += 1
                else:
                    dead_w += 1
            else:
                work[y][x] = c
                if c == "B":
                    black_stones += 1
                else:
                    white_stones += 1

    visited = [[False] * size for _ in range(size)]
    b_terr = 0
    w_terr = 0
    open_pts: list[tuple[int, int]] = []
    dirs = ((-1, 0), (1, 0), (0, -1), (0, 1))

    for y in range(size):
        for x in range(size):
            if work[y][x] is not None or visited[y][x]:
                continue
            stack = [(x, y)]
            visited[y][x] = True
            region: list[tuple[int, int]] = []
            tb = False
            tw = False
            while stack:
                cx, cy = stack.pop()
                region.append((cx, cy))
                for dx, dy in dirs:
                    nx, ny = cx + dx, cy + dy
                    if 0 <= nx < size and 0 <= ny < size:
                        v = work[ny][nx]
                        if v == "B":
                            tb = True
                        elif v == "W":
                            tw = True
                        elif not visited[ny][nx]:
                            visited[ny][nx] = True
                            stack.append((nx, ny))
            if tb and not tw:
                b_terr += len(region)
            elif tw and not tb:
                w_terr += len(region)
            elif len(region) >= 4:
                open_pts.extend(region)

    for rx, ry in open_pts:
        own = ownership[ry][rx]
        if own >= 0.35:
            b_terr += 1
        elif own <= -0.35:
            w_terr += 1

    b_cap = black_captures + dead_w
    w_cap = white_captures + dead_b
    if ruleset == "chinese":
        b_tot = black_stones + b_terr
        w_tot = white_stones + w_terr + komi
    else:
        b_tot = b_terr + b_cap
        w_tot = w_terr + w_cap + komi
    margin = b_tot - w_tot
    if abs(margin) < 0.05:
        return ("Draw", 0.0, len(open_pts))
    w = "B" if margin > 0 else "W"
    return (f"{w}+{abs(margin):.1f}".removesuffix(".0"), margin, len(open_pts))


def main() -> None:
    fixtures_path = Path(sys.argv[1] if len(sys.argv) > 1 else "/bench/bench_messy_fixtures.json")
    games = json.loads(fixtures_path.read_text(encoding="utf-8"))
    if not games:
        print("No games in fixture file.")
        return

    scorer = PersistentKataGoScorer()
    print(f"Benchmarking {len(games)} MESSIEST 19x19 games on production KataGo Eigen CPU (b10c128, 28 visits)...")
    print("-" * 118)
    print(
        f"{'#':>2} | {'Game':<34} | {'Rule':<4} | {'Official':<8} | {'LocalMC':<8} | {'CPU-Score':<9} | {'KataLead':<8} | {'WinOK':<5} | {'ms':>5}"
    )
    print("-" * 118)

    local_win_ok = 0
    cpu_win_ok = 0
    katago_win_ok = 0
    cpu_exact_ok = 0

    try:
        for idx, g in enumerate(games, 1):
            t0 = time.perf_counter()
            res = scorer.score_position(
                board_size=19,
                board=g["board"],
                to_play=g["toPlay"],
                ruleset=g["ruleset"],
                komi=float(g["komi"]),
                moves=g["moves"],
                handicap=0,
                max_visits=28,
            )
            elapsed = int((time.perf_counter() - t0) * 1000)

            cpu_text, cpu_margin, _ = score_from_ownership(
                g["board"],
                res["deadStones"],
                res["ownership"],
                g["ruleset"],
                float(g["komi"]),
                int(g["blackCaptures"]),
                int(g["whiteCaptures"]),
            )
            official_winner = g["officialWinner"]
            official_margin = float(g["officialMargin"])
            cpu_winner = "B" if cpu_margin > 0 else ("W" if cpu_margin < 0 else "Draw")
            kata_lead = float(res["scoreLead"])
            kata_winner = "B" if kata_lead > 0 else ("W" if kata_lead < 0 else "Draw")
            kata_text = f"{kata_winner}+{abs(kata_lead):.1f}" if kata_winner != "Draw" else "Draw"

            if g["localWinnerOk"]:
                local_win_ok += 1
            win_ok = cpu_winner == official_winner
            if win_ok:
                cpu_win_ok += 1
            if kata_winner == official_winner:
                katago_win_ok += 1
            if abs(cpu_margin - official_margin) <= 1.0:
                cpu_exact_ok += 1

            print(
                f"{idx:>2} | {g['name'][:34]:<34} | {g['ruleset'][:4]:<4} | "
                f"{g['officialRe']:<8} | {g['localRe']:<8} | {cpu_text:<9} | {kata_text:<8} | "
                f"{'YES' if win_ok else 'NO':<5} | {elapsed:>5}"
            )
    finally:
        scorer.shutdown()

    print("-" * 118)
    n = len(games)
    print(f"Local goScoring.ts winner accuracy on these {n} hardest games : {local_win_ok}/{n} ({local_win_ok*100/n:.0f}%)")
    print(f"CPU KataGo + goScoring winner accuracy                        : {cpu_win_ok}/{n} ({cpu_win_ok*100/n:.0f}%)")
    print(f"CPU KataGo direct scoreLead winner accuracy                   : {katago_win_ok}/{n} ({katago_win_ok*100/n:.0f}%)")
    print(f"CPU KataGo within <=1.0 pt of official margin                 : {cpu_exact_ok}/{n} ({cpu_exact_ok*100/n:.0f}%)")


if __name__ == "__main__":
    main()

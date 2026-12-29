import type { BoardSize } from './goEngine';
import type { CurriculumTier, UserProfile } from '../types/models';

/**
 * Parses a Go rank string (e.g. "30k", "15k", "1k", "1d", "5d") into a comparable numeric scale:
 * 30k = -30, ..., 1k = -1, 1d = 0, 2d = 1, ..., 9d = 8.
 */
export function parseGoRankValue(rawRank: string | null | undefined): number {
  const s = (rawRank ?? '').trim().toLowerCase();
  const kMatch = /^(\d{1,2})\s*k/.exec(s);
  if (kMatch) return -Math.min(35, Math.max(1, Number(kMatch[1])));
  const dMatch = /^(\d{1,2})\s*d/.exec(s);
  if (dMatch) return Math.min(9, Math.max(1, Number(dMatch[1]))) - 1;
  return -30;
}

/**
 * Returns the pedagogically appropriate default board size for a class tier:
 * - Beginner (30k–16k): 9×9
 * - Intermediate (15k–9k): 13×13
 * - Advanced & Dan (8k+): 19×19
 */
export function defaultBoardSizeForTier(tier: CurriculumTier): BoardSize {
  if (tier === 'beginner') return 9;
  if (tier === '15k-9k') return 13;
  return 19;
}

export interface RankMatchedPair {
  black: UserProfile;
  white: UserProfile;
  rankGap: number;
  suggestedHandicap: number;
}

/**
 * Computes pedagogically calibrated handicap stones for a rank gap & board size:
 * - 9×9: 1 stone per 3 ranks (max 4, requires >= 6 rank gap for 2 stones)
 * - 13×13: 1 stone per 2 ranks (max 6, requires >= 4 rank gap for 2 stones)
 * - 19×19: 1 stone per 1 rank (max 9, requires >= 2 rank gap for 2 stones)
 */
export function suggestedHandicapForGap(
  rankGap: number,
  boardSize: BoardSize
): number {
  const gap = Math.max(0, Math.floor(rankGap));
  if (boardSize === 9) {
    const stones = Math.floor(gap / 3);
    return stones >= 2 ? Math.min(4, stones) : 0;
  }
  if (boardSize === 13) {
    const stones = Math.floor(gap / 2);
    return stones >= 2 ? Math.min(6, stones) : 0;
  }
  return gap >= 2 ? Math.min(9, gap) : 0;
}

/**
 * Pairs students by closest rank strength (stronger takes White, weaker takes Black).
 * For odd rosters, selects the bye student whose omission minimizes the sum of squared rank gaps
 * across all remaining pairs so we never create an extreme mismatch just to drop the strongest student (Codex N1).
 */
export function pairStudentsByRank(
  students: readonly UserProfile[],
  boardSize: BoardSize
): {
  pairs: RankMatchedPair[];
  byeStudent: UserProfile | null;
} {
  const sorted = [...students].sort((a, b) => {
    const diff = parseGoRankValue(a.rank) - parseGoRankValue(b.rank);
    if (diff !== 0) return diff;
    return a.displayName.localeCompare(b.displayName);
  });

  if (sorted.length < 2) {
    return { pairs: [], byeStudent: sorted[0] ?? null };
  }

  let byeIndex = -1;
  if (sorted.length % 2 === 1) {
    let bestCost = Number.POSITIVE_INFINITY;
    for (let skip = 0; skip < sorted.length; skip += 1) {
      let cost = 0;
      let prevVal: number | null = null;
      for (let i = 0; i < sorted.length; i += 1) {
        if (i === skip) continue;
        const v = parseGoRankValue(sorted[i].rank);
        if (prevVal === null) {
          prevVal = v;
        } else {
          const g = v - prevVal;
          cost += g * g;
          prevVal = null;
        }
      }
      if (cost < bestCost) {
        bestCost = cost;
        byeIndex = skip;
      }
    }
  }

  const byeStudent = byeIndex >= 0 ? sorted[byeIndex] : null;
  const active =
    byeIndex >= 0 ? sorted.filter((_, idx) => idx !== byeIndex) : sorted;

  const pairs: RankMatchedPair[] = [];
  for (let i = 0; i + 1 < active.length; i += 2) {
    const weaker = active[i];
    const stronger = active[i + 1];
    const gap = Math.max(
      0,
      parseGoRankValue(stronger.rank) - parseGoRankValue(weaker.rank)
    );
    pairs.push({
      black: weaker,
      white: stronger,
      rankGap: gap,
      suggestedHandicap: suggestedHandicapForGap(gap, boardSize),
    });
  }
  return { pairs, byeStudent };
}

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
 * Pairs students by closest rank strength (stronger takes White, weaker takes Black)
 * instead of random shuffling that pits 30k beginners against 1d players (Claude P1-5).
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

  const maxHandicap = boardSize === 9 ? 5 : 9;
  const pairs: RankMatchedPair[] = [];
  for (let i = 0; i + 1 < sorted.length; i += 2) {
    const weaker = sorted[i];
    const stronger = sorted[i + 1];
    const gap = Math.max(
      0,
      parseGoRankValue(stronger.rank) - parseGoRankValue(weaker.rank)
    );
    const suggestedHandicap =
      gap >= 2 ? Math.min(maxHandicap, gap) : 0;
    pairs.push({
      black: weaker,
      white: stronger,
      rankGap: gap,
      suggestedHandicap,
    });
  }
  const byeStudent =
    sorted.length % 2 === 1 ? sorted[sorted.length - 1] : null;
  return { pairs, byeStudent };
}

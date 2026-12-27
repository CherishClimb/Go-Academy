import type { AiHighlight, DefaultPuzzleTopic, PuzzleLevel, PuzzleSourceCategory, PuzzleStage, PuzzleTags, PuzzleTopic, TaughtLevel } from '../types/puzzle.ts';

export const TAUGHT_LEVELS = ['beginner', '15k-9k', '8k-4k', '3k-1k', '1d-3d'] as const satisfies readonly TaughtLevel[];
export const PUZZLE_LEVELS = ['beginner', '15k-9k', '8k-4k', '3k-1k', '1d-3d', '4d+'] as const satisfies readonly PuzzleLevel[];
export const PUZZLE_STAGES = ['布局', '中盘', '收官'] as const satisfies readonly PuzzleStage[];
export const PUZZLE_SOURCE_CATEGORIES = ['teacher', 'pro', 'student'] as const satisfies readonly PuzzleSourceCategory[];

const LEGACY_LEVEL_MAP: Record<string, PuzzleLevel> = {
  elementary: '15k-9k',
  intermediate: '8k-4k',
  advanced: '3k-1k',
  dan: '1d-3d',
  '1d-2d': '1d-3d',
  '3d+': '4d+',
};

export function normalizeLegacyLevel(value: unknown): PuzzleLevel | undefined {
  if (typeof value !== 'string') return undefined;
  if ((PUZZLE_LEVELS as readonly string[]).includes(value)) return value as PuzzleLevel;
  return LEGACY_LEVEL_MAP[value];
}

export function normalizeTaughtLevel(value: unknown): TaughtLevel | undefined {
  const mapped = normalizeLegacyLevel(value);
  if (!mapped || mapped === '4d+') return undefined;
  return mapped;
}

/** Returns all normalized levels for a puzzle in canonical order (supports legacy single `level` & multi `levels`). */
export function getPuzzleLevels(item: {
  level?: PuzzleLevel;
  levels?: readonly PuzzleLevel[];
}): PuzzleLevel[] {
  const set = new Set<PuzzleLevel>();
  if (item.levels) {
    for (const raw of item.levels) {
      const mapped = normalizeLegacyLevel(raw);
      if (mapped) set.add(mapped);
    }
  }
  if (item.level) {
    const mapped = normalizeLegacyLevel(item.level);
    if (mapped) set.add(mapped);
  }
  return PUZZLE_LEVELS.filter((lvl) => set.has(lvl));
}

export function puzzleHasLevel(
  item: { level?: PuzzleLevel; levels?: readonly PuzzleLevel[] },
  target: PuzzleLevel
): boolean {
  return getPuzzleLevels(item).includes(target);
}
export const PUZZLE_TOPICS = ['死活', '对杀', '手筋', '形状', '方向', '定式', '官子', '厚薄/攻防'] as const satisfies readonly DefaultPuzzleTopic[];
export const AI_HIGHLIGHTS = ['妙手', '恶手', '官子亏目'] as const satisfies readonly AiHighlight[];

function tagArray<T extends string>(value: unknown, allowed: readonly T[], path: string): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${path}: expected an array`);
  const result: T[] = [];
  for (const tag of value) {
    if (typeof tag !== 'string' || !allowed.includes(tag as T)) {
      throw new Error(`${path}: invalid tag ${JSON.stringify(tag)}`);
    }
    if (!result.includes(tag as T)) result.push(tag as T);
  }
  return result;
}

function topicArray(value: unknown, path: string): PuzzleTopic[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${path}: expected an array`);
  const result: PuzzleTopic[] = [];
  for (const tag of value) {
    if (typeof tag !== 'string' || tag.trim().length === 0) {
      throw new Error(`${path}: expected non-empty string tag`);
    }
    const clean = tag.trim();
    if (!result.includes(clean)) result.push(clean);
  }
  return result;
}

/** Missing legacy level/stage stay absent: a board position alone cannot determine them. */
export function normalizePuzzleTags(value: {
  level?: unknown; levels?: unknown; stage?: unknown; topic?: unknown; aiHighlight?: unknown;
}, path = 'puzzle'): Omit<PuzzleTags, 'stage'> & { level?: PuzzleLevel; levels?: PuzzleLevel[]; stage?: PuzzleStage } {
  const levelSet = new Set<PuzzleLevel>();
  const rawLevel = value.level;
  if (rawLevel !== undefined) {
    const mapped = normalizeLegacyLevel(rawLevel);
    if (mapped === undefined) {
      throw new Error(`${path}.level: expected one of ${PUZZLE_LEVELS.join(', ')}`);
    }
    levelSet.add(mapped);
  }
  const rawLevels = value.levels;
  if (rawLevels !== undefined) {
    if (!Array.isArray(rawLevels)) {
      throw new Error(`${path}.levels: expected an array`);
    }
    for (const entry of rawLevels) {
      const mapped = normalizeLegacyLevel(entry);
      if (mapped === undefined) {
        throw new Error(`${path}.levels: invalid level ${JSON.stringify(entry)}`);
      }
      levelSet.add(mapped);
    }
  }
  const levels = PUZZLE_LEVELS.filter((lvl) => levelSet.has(lvl));
  const stage = value.stage;
  if (stage !== undefined && !PUZZLE_STAGES.includes(stage as PuzzleStage)) {
    throw new Error(`${path}.stage: expected 布局, 中盘 or 收官`);
  }
  return {
    ...(levels.length > 0 ? { level: levels[0], levels } : {}),
    ...(stage === undefined ? {} : { stage: stage as PuzzleStage }),
    topic: topicArray(value.topic, `${path}.topic`),
    aiHighlight: tagArray(value.aiHighlight, AI_HIGHLIGHTS, `${path}.aiHighlight`),
  };
}

export function stageForMove(moveNumber: number): PuzzleStage {
  if (!Number.isSafeInteger(moveNumber) || moveNumber < 1) throw new Error('moveNumber: expected a positive integer');
  return moveNumber <= 40 ? '布局' : moveNumber <= 150 ? '中盘' : '收官';
}

export function highlightsForMetrics(metrics: { topGap: number; winrateDrop: number; scoreLoss: number }): AiHighlight[] {
  for (const field of ['topGap', 'winrateDrop', 'scoreLoss'] as const) {
    if (!Number.isFinite(metrics[field])) {
      throw new Error(`${field}: expected a finite number`);
    }
  }
  const result: AiHighlight[] = [];
  if (metrics.topGap >= 10) result.push('妙手');
  if (metrics.winrateDrop >= 10) result.push('恶手');
  if (metrics.scoreLoss >= 3) result.push('官子亏目');
  return result;
}

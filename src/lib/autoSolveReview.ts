import type { VariationMoveNode } from '../types/puzzle.ts';
import { hasRightAnswer } from './solvedTree.ts';
import type { ComparisonVerdict } from './sgfAutoSolve.ts';

export type AutoSolveQueueFilter =
  | 'all'
  | 'pending'
  | 'solved'
  | 'unverified'
  | 'verified'
  | 'diff';

/**
 * Only problems with at least one confirmed non-pass right first move may be marked human-verified
 * (consistent with ADR-012 #3: students have no Pass button on puzzle boards).
 */
export function canMarkHumanVerified(moves: readonly VariationMoveNode[]): boolean {
  return (
    hasRightAnswer(moves) &&
    moves.some((m) => m.outcome === 'right' && !m.pass && m.x !== undefined && m.y !== undefined)
  );
}

/**
 * Reconciles `humanVerified` against the canonical `moves` tree:
 * if edits or imports leave no confirmed right board move, humanVerified is cleared automatically.
 */
export function reconcileHumanVerified(
  humanVerified: boolean | undefined,
  moves: readonly VariationMoveNode[]
): boolean {
  return humanVerified === true && canMarkHumanVerified(moves);
}

export interface BatchSolveCandidate {
  id: string;
  humanVerified?: boolean;
}

/**
 * Selects which items a batch AI run will solve:
 * - When checkboxes are selected, human-verified items are automatically skipped so reviewed
 *   answers are never overwritten by accidental batch re-runs.
 * - When no checkboxes are selected (single active item), returns the active item directly
 *   (the UI prompts for explicit confirmation before re-running a verified active item).
 */
export function selectBatchSolveTargets<T extends BatchSolveCandidate>(
  items: readonly T[],
  checkedIds: ReadonlySet<string>,
  activeItem: T | null
): {
  mode: 'batch' | 'single' | 'empty';
  targets: T[];
  skippedVerified: T[];
} {
  if (checkedIds.size > 0) {
    const selected = items.filter((it) => checkedIds.has(it.id));
    if (selected.length === 0) {
      return { mode: 'empty', targets: [], skippedVerified: [] };
    }
    const targets: T[] = [];
    const skippedVerified: T[] = [];
    for (const item of selected) {
      if (item.humanVerified === true) skippedVerified.push(item);
      else targets.push(item);
    }
    return { mode: 'batch', targets, skippedVerified };
  }
  if (!activeItem) {
    return { mode: 'empty', targets: [], skippedVerified: [] };
  }
  return { mode: 'single', targets: [activeItem], skippedVerified: [] };
}

/**
 * Single source of truth for SGF Auto-Solve queue filtering.
 */
export function matchesAutoSolveFilter(params: {
  status: 'pending' | 'solving' | 'solved' | 'review' | 'error';
  humanVerified?: boolean;
  filter: AutoSolveQueueFilter;
  diffVerdict?: ComparisonVerdict;
}): boolean {
  const { status, humanVerified, filter, diffVerdict } = params;
  switch (filter) {
    case 'all':
      return true;
    case 'pending':
      return status !== 'solved';
    case 'solved':
      return status === 'solved';
    case 'unverified':
      return humanVerified !== true;
    case 'verified':
      return humanVerified === true;
    case 'diff':
      return diffVerdict === 'diff';
  }
}

/**
 * Finds the next unverified problem after `currentId` (wrapping around),
 * preferring the currently filtered list before falling back to the full queue.
 */
export function findNextUnverifiedId<T extends BatchSolveCandidate>(
  orderedItems: readonly T[],
  currentId: string
): string | null {
  if (orderedItems.length === 0) return null;
  const idx = orderedItems.findIndex((it) => it.id === currentId);
  const start = idx >= 0 ? idx + 1 : 0;
  for (let step = 0; step < orderedItems.length; step += 1) {
    const cand = orderedItems[(start + step) % orderedItems.length];
    if (cand.id !== currentId && cand.humanVerified !== true) {
      return cand.id;
    }
  }
  return null;
}

import type { VariationMoveNode } from '../types/puzzle.ts';
import { hasRightAnswer } from './solvedTree.ts';
import type { ComparisonVerdict, ParsedSgfSolveItem } from './sgfAutoSolve.ts';

export const QUEUE_PAGE_SIZE = 50;

/** Slice after filtering. The list, checkbox range and quick actions share this exact page. */
export function queuePageRows<T>(filtered: readonly T[], page: number): T[] {
  const offset = (page - 1) * QUEUE_PAGE_SIZE;
  return filtered.slice(offset, offset + QUEUE_PAGE_SIZE);
}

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

/** Only moves and judgments matter. A change to notes, tags or engine figures keeps the review. */
export function sameReviewedAnswers(
  before: readonly VariationMoveNode[],
  after: readonly VariationMoveNode[]
): boolean {
  return before.length === after.length && before.every((m, i) => {
    const next = after[i];
    return m.color === next.color && m.x === next.x && m.y === next.y &&
      Boolean(m.pass) === Boolean(next.pass) && m.outcome === next.outcome &&
      sameReviewedAnswers(m.children, next.children);
  });
}

/** The comparison badge checks only the first move. Approval requires the whole set of lines. */
export function matchesConfirmedBookAnswers(item: {
  parsed: Pick<ParsedSgfSolveItem, 'originalBranches' | 'toPlay' | 'turnConflict' | 'existingMoveCount' | 'rawSgf'>;
  moves: readonly VariationMoveNode[];
}): boolean {
  const { originalBranches: book, toPlay, turnConflict, existingMoveCount, rawSgf } = item.parsed;
  if (!book?.length || turnConflict || !canMarkHumanVerified(item.moves)) return false;
  // IT means "interesting", not "correct". The preview treats it as a useful hint.
  if (rawSgf && /\bIT\s*\[/.test(rawSgf)) return false;
  const key = (color: string, x: number, y: number) => `${color}:${x},${y}`;
  const expected = new Set<string>();
  const prefixes = new Set<string>();
  // The SGF preview caps depth and fanout. Restored progress can lack the full move count,
  // so leave previews at the extraction limits for the teacher to inspect.
  if (book.length >= 16) return false;
  const replies = new Map<string, Set<string>>();
  for (const [index, line] of book.entries()) {
    if (
      !line.moves?.length || !Array.isArray(line.pv) || line.pv.length !== line.moves.length ||
      line.pv.includes('PASS') || line.moves.length >= 20 || line.moves[0].color !== toPlay
    ) return false;
    let path = '';
    for (const m of line.moves) {
      const step = key(m.color, m.x, m.y);
      if (!rawSgf) {
        const choices = replies.get(path) ?? new Set<string>();
        choices.add(step);
        if (choices.size >= (path ? 3 : 12)) return false;
        replies.set(path, choices);
      }
      path = path ? path + '/' + step : step;
      prefixes.add(path);
    }
    if (line.hintOutcome === 'wrong') continue;
    if (
      line.hintOutcome !== 'right' || line.assumed || (index === 0 && line.assumed === undefined) ||
      (line.firstOutcome !== undefined && line.firstOutcome !== 'right')
    ) return false;
    expected.add(path);
  }
  if (!expected.size || prefixes.size < existingMoveCount) return false;

  function visit(nodes: readonly VariationMoveNode[], prefix: string): boolean {
    let confirmed = false;
    for (const node of nodes) {
      if (node.outcome === 'wrong') continue;
      if (node.outcome !== 'right' || node.pass || node.x == null || node.y == null) return false;
      const path = prefix + key(node.color, node.x, node.y);
      if (node.children.length) {
        if (!visit(node.children, path + '/')) return false;
      } else if (!expected.delete(path)) return false;
      confirmed = true;
    }
    return confirmed;
  }
  return visit(item.moves, '') && expected.size === 0;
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

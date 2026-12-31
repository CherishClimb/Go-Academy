/**
 * What a puzzle looks like inside `problemPool`, independent of the Firestore SDK so that every
 * rule here can be tested.
 *
 * Firestore allows 20 nested levels and each ply uses two, so a tree of up to 8 plies is stored
 * in `moves` and a deeper one as text in `movesJson`. Documents are updated by merging, which
 * keeps every field that is not mentioned: writing one of the two must remove the other, or an
 * old tree stays behind and hides the new one.
 */
import type { AuthorDraftPuzzle } from '../types/curriculum.ts';
import type { VariationMoveNode } from '../types/puzzle.ts';
import { normalizeDraftPuzzle } from './packExport.ts';

/** Marks a field that must be deleted from the stored document. */
export const REMOVE_FIELD: unique symbol = Symbol('remove field');

export type PoolFields = Record<string, unknown>;

export const MAX_NESTED_PLIES = 8;
/** Firestore rejects documents above 1 MiB; stay clear of it. */
export const MAX_POOL_DOC_BYTES = 900 * 1024;

/** Firestore document IDs cannot contain '/'. Keep IDs readable and deterministic. */
export function toPoolDocId(puzzleId: string): string {
  return puzzleId.trim().replace(/[/#?]+/g, '_');
}

export function treeDepth(nodes: readonly VariationMoveNode[]): number {
  return nodes.reduce((max, n) => Math.max(max, 1 + treeDepth(n.children ?? [])), 0);
}

/** The two storage fields for a tree: exactly one is set, the other one removed. */
export function treeFields(moves: readonly VariationMoveNode[]): PoolFields {
  if (moves.length === 0) return { moves: REMOVE_FIELD, movesJson: REMOVE_FIELD };
  return treeDepth(moves) > MAX_NESTED_PLIES
    ? { moves: REMOVE_FIELD, movesJson: JSON.stringify(moves) }
    : { moves, movesJson: REMOVE_FIELD };
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripUndefined) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Validates a puzzle and turns it into document fields.
 * - `moves` missing: the caller knows nothing about the tree, the stored one is left alone.
 * - `moves: []`: the tree was cleared on purpose, so nothing of it may survive.
 */
export function buildPoolFields(puzzle: AuthorDraftPuzzle): { docId: string; fields: PoolFields } {
  const normalized = normalizeDraftPuzzle({
    ...puzzle,
    id: toPoolDocId(puzzle.id),
    status: puzzle.status ?? 'ready',
  });
  const { moves, ...rest } = stripUndefined(normalized);
  return {
    docId: normalized.id,
    fields: {
      ...rest,
      ...(moves === undefined ? {} : treeFields(moves)),
      ...(moves?.length === 0
        ? { rightMoves: rest.rightMoves ?? [], wrongMoves: rest.wrongMoves ?? [] }
        : {}),
      commercialUse: true,
    },
  };
}

/** Only the answer fields, for updating a puzzle without touching its tags or texts. */
export function answerFields(fields: PoolFields): PoolFields {
  const names = ['moves', 'movesJson', 'rightMoves', 'wrongMoves'];
  return Object.fromEntries(Object.entries(fields).filter(([name]) => names.includes(name)));
}

/** Fields as a newly created document needs them: nothing to remove yet. */
export function withoutRemovals(fields: PoolFields): PoolFields {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== REMOVE_FIELD));
}

const firstMoveKeys = (list: unknown, outcome?: string): string =>
  (Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [])
    .filter((n) => n && (outcome === undefined || n.outcome === outcome))
    .map((n) => (n.pass === true || n.type === 'pass' ? 'pass' : `${n.x},${n.y}`))
    .sort()
    .join(' ');

/**
 * Reads the stored tree. Documents written before this was fixed can hold both fields; the
 * answers were always written together with the current tree, so they tell which one is current.
 */
export function readStoredTree(data: Record<string, unknown>): unknown {
  let fromJson: unknown;
  if (typeof data.movesJson === 'string') {
    try {
      fromJson = JSON.parse(data.movesJson);
    } catch {
      fromJson = undefined;
    }
  }
  if (!Array.isArray(fromJson)) return data.moves;
  if (!Array.isArray(data.moves) || data.moves.length === 0) return fromJson;
  const matches = (tree: unknown) =>
    firstMoveKeys(tree, 'right') === firstMoveKeys(data.rightMoves) &&
    firstMoveKeys(tree, 'wrong') === firstMoveKeys(data.wrongMoves);
  return matches(data.moves) && !matches(fromJson) ? data.moves : fromJson;
}

export const byteLength = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

/** Identifies the starting position; the order of the stones does not matter. */
export function positionKey(puzzle: { boardSize?: unknown; stones?: unknown }): string {
  const stones = Array.isArray(puzzle.stones)
    ? (puzzle.stones as Array<Record<string, unknown>>)
    : [];
  return `${puzzle.boardSize}|${stones.map((s) => `${s.color}${s.x},${s.y}`).sort().join(' ')}`;
}

export interface PlannedWrite {
  docId: string;
  title: string;
  fields: PoolFields;
  /** False when a document with this ID is already stored. */
  isNew: boolean;
  bytes: number;
}

export type BatchProblem = {
  docId: string;
  title: string;
  reason: 'invalid' | 'too_large' | 'different_position' | 'duplicate_id';
  detail?: string;
};

/** Raised before anything was written, or with the exact range that was not. */
export class PoolSaveError extends Error {
  readonly problems: BatchProblem[];
  readonly savedCount: number;
  readonly unsavedIds: string[];
  constructor(message: string, info: { problems?: BatchProblem[]; savedCount?: number; unsavedIds?: string[] }) {
    super(message);
    this.name = 'PoolSaveError';
    this.problems = info.problems ?? [];
    this.savedCount = info.savedCount ?? 0;
    this.unsavedIds = info.unsavedIds ?? [];
  }
}

/**
 * Checks a whole import before the first write. A document that already exists under the same ID
 * with ANOTHER position is a different problem: overwriting it would silently change every
 * lecture that uses it.
 */
export function planPoolWrites(
  puzzles: readonly AuthorDraftPuzzle[],
  existing: ReadonlyMap<string, { boardSize?: unknown; stones?: unknown }>
): PlannedWrite[] {
  const problems: BatchProblem[] = [];
  const planned = new Map<string, PlannedWrite>();
  for (const puzzle of puzzles) {
    const title = puzzle.title;
    let built: ReturnType<typeof buildPoolFields>;
    try {
      built = buildPoolFields(puzzle);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : undefined;
      problems.push({ docId: toPoolDocId(String(puzzle.id)), title, reason: 'invalid', detail });
      continue;
    }
    const { docId, fields } = built;
    const bytes = byteLength(withoutRemovals(fields));
    const stored = existing.get(docId);
    if (planned.has(docId)) problems.push({ docId, title, reason: 'duplicate_id' });
    else if (bytes > MAX_POOL_DOC_BYTES) problems.push({ docId, title, reason: 'too_large' });
    else if (stored && positionKey(stored) !== positionKey(puzzle)) {
      problems.push({ docId, title, reason: 'different_position' });
    }
    planned.set(docId, { docId, title, fields, isNew: !stored, bytes });
  }
  if (problems.length > 0) {
    throw new PoolSaveError(`${problems.length} problem(s) cannot be saved; nothing was written.`, {
      problems,
    });
  }
  return [...planned.values()];
}

/** Groups writes so that no request exceeds Firestore's limits. */
export function splitIntoBatches(
  writes: readonly PlannedWrite[],
  maxDocs = 250,
  maxBytes = 4 * 1024 * 1024
): PlannedWrite[][] {
  const batches: PlannedWrite[][] = [];
  let current: PlannedWrite[] = [];
  let bytes = 0;
  for (const write of writes) {
    if (current.length > 0 && (current.length >= maxDocs || bytes + write.bytes > maxBytes)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(write);
    bytes += write.bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Commits batch after batch and says exactly what is missing when one of them fails. */
export async function commitBatches(
  batches: readonly PlannedWrite[][],
  commit: (batch: readonly PlannedWrite[]) => Promise<void>,
  onProgress?: (saved: number, total: number) => void
): Promise<number> {
  const all = batches.flat();
  let saved = 0;
  for (const batch of batches) {
    try {
      await commit(batch);
    } catch (err: unknown) {
      throw new PoolSaveError(err instanceof Error ? err.message : 'Saving failed.', {
        savedCount: saved,
        unsavedIds: all.slice(saved).map((w) => w.docId),
      });
    }
    saved += batch.length;
    onProgress?.(saved, all.length);
  }
  return saved;
}

/** Message for the person who pressed the button. */
export function describePoolSaveError(err: unknown, locale: 'zh' | 'en' | 'de'): string {
  if (!(err instanceof PoolSaveError)) return err instanceof Error ? err.message : String(err);
  const pick = (zh: string, en: string, de: string) => ({ zh, en, de })[locale];
  if (err.problems.length === 0) {
    const total = err.savedCount + err.unsavedIds.length;
    const range = `${err.unsavedIds[0]} … ${err.unsavedIds[err.unsavedIds.length - 1]}`;
    return pick(
      `保存中断：共 ${total} 题，已存 ${err.savedCount} 题，未存 ${err.unsavedIds.length} 题（${range}）。再导入一次即可补齐，不会产生重复。原因：${err.message}`,
      `Saving stopped: ${err.savedCount} of ${total} saved, ${err.unsavedIds.length} missing (${range}). Import again to complete; nothing is duplicated. Reason: ${err.message}`,
      `Speichern abgebrochen: ${err.savedCount} von ${total} gespeichert, ${err.unsavedIds.length} fehlen (${range}). Einfach erneut importieren, es entstehen keine Duplikate. Grund: ${err.message}`
    );
  }
  const reasons: Record<BatchProblem['reason'], string> = {
    invalid: pick('数据有误', 'invalid data', 'ungültige Daten'),
    too_large: pick('变化图太大', 'variation tree too large', 'Variantenbaum zu groß'),
    different_position: pick(
      '题库里同编号的是另一道题',
      'this ID is already used by a different position',
      'diese ID gehört schon zu einer anderen Stellung'
    ),
    duplicate_id: pick('编号重复', 'duplicate ID', 'doppelte ID'),
  };
  const list = err.problems
    .slice(0, 5)
    .map((p) => `${p.title} [${p.docId}]: ${reasons[p.reason]}${p.detail ? ` (${p.detail})` : ''}`)
    .join('; ');
  const more = err.problems.length > 5 ? ' …' : '';
  const hint = err.problems.some((p) => p.reason === 'different_position')
    ? pick(
        '如果这是另一本书，请换一个题集编号；如果是要更正棋形，请先在题库里删除旧题。',
        'If this is another book, give it a different collection ID; to correct a position, delete the old problem from the pool first.',
        'Für ein anderes Buch bitte eine andere Sammlungs-ID vergeben; zum Korrigieren der Stellung zuerst die alte Aufgabe löschen.'
      )
    : '';
  return pick(
    `没有写入任何题目。有 ${err.problems.length} 题不能保存：${list}${more}。${hint}`,
    `Nothing was saved. ${err.problems.length} problem(s) cannot be stored: ${list}${more}. ${hint}`,
    `Nichts wurde gespeichert. ${err.problems.length} Aufgabe(n) sind nicht speicherbar: ${list}${more}. ${hint}`
  ).trim();
}

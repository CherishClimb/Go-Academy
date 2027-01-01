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
import type { PuzzleAnswer, VariationMoveNode } from '../types/puzzle.ts';
import { normalizeDraftPuzzle } from './packExport.ts';
import { answersFromTree, firstMoveKey, resolveOutcomes } from './solvedTree.ts';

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
 * The answer lists that belong to a tree. Lists the caller still holds decide nothing: they only
 * name the outcome of first moves without one, and keep engine figures the tree has no place for.
 */
function answerLists(
  puzzle: Pick<AuthorDraftPuzzle, 'boardSize' | 'rightMoves' | 'wrongMoves'>,
  moves: readonly VariationMoveNode[]
): { rightMoves: PuzzleAnswer[]; wrongMoves: PuzzleAnswer[] } {
  const derived = answersFromTree(
    puzzle.boardSize,
    resolveOutcomes(moves, puzzle.rightMoves, puzzle.wrongMoves)
  );
  const keep = (list: PuzzleAnswer[], held: readonly PuzzleAnswer[] = []) =>
    list.map((a) => ({ ...held.find((h) => firstMoveKey(h) === firstMoveKey(a)), ...a }));
  return {
    rightMoves: keep(derived.rightMoves, puzzle.rightMoves),
    wrongMoves: keep(derived.wrongMoves, puzzle.wrongMoves),
  };
}

/**
 * Validates a puzzle and turns it into document fields.
 * - `moves` missing: the caller knows nothing about the tree, the stored one is left alone.
 * - `moves` given, also `[]` for "cleared on purpose": both answer lists follow from it, whatever
 *   `rightMoves` / `wrongMoves` the caller still holds.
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
      ...(moves === undefined ? {} : { ...treeFields(moves), ...stripUndefined(answerLists(normalized, moves)) }),
      commercialUse: true,
    },
  };
}

const ANSWER_FIELDS = ['moves', 'movesJson', 'rightMoves', 'wrongMoves'];

/** Only the answer fields, for updating a puzzle without touching its tags or texts. */
export function answerFields(fields: PoolFields): PoolFields {
  return Object.fromEntries(Object.entries(fields).filter(([name]) => ANSWER_FIELDS.includes(name)));
}

/**
 * What an update of `stored` may write. A caller that brings answers but no tree (a position
 * saved again from a game) must not change the answers beside a tree that stays as it is.
 */
export function mergeFields(fields: PoolFields, stored: PoolFields): PoolFields {
  const hasTree = (Array.isArray(stored.moves) && stored.moves.length > 0) || Boolean(stored.movesJson);
  if (!hasTree || 'moves' in fields) return fields;
  return Object.fromEntries(
    Object.entries(fields).filter(([name]) => name !== 'rightMoves' && name !== 'wrongMoves')
  );
}

/** A stored document as it is once `fields` have been written to it. */
export function applyFields(stored: PoolFields, fields: PoolFields): PoolFields {
  return withoutRemovals({ ...stored, ...fields });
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

/** Same content gives the same text, whatever the order of the keys. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v
  );
}

/**
 * Reads the stored tree. Documents written before this was fixed can hold both fields; the
 * answers were always written together with the current tree, so they tell which one is current.
 * When they fit both trees (or neither), nobody can know: `other` then holds the second one,
 * and a teacher has to choose.
 */
export function readStoredTrees(data: Record<string, unknown>): { tree: unknown; other?: unknown[] } {
  let fromJson: unknown;
  if (typeof data.movesJson === 'string') {
    try {
      fromJson = JSON.parse(data.movesJson);
    } catch {
      fromJson = undefined;
    }
  }
  if (!Array.isArray(fromJson)) return { tree: data.moves };
  if (!Array.isArray(data.moves) || data.moves.length === 0) return { tree: fromJson };
  const fits = (tree: unknown) =>
    firstMoveKeys(tree, 'right') === firstMoveKeys(data.rightMoves) &&
    firstMoveKeys(tree, 'wrong') === firstMoveKeys(data.wrongMoves);
  const plainFits = fits(data.moves);
  if (plainFits !== fits(fromJson)) return { tree: plainFits ? data.moves : fromJson };
  return canonical(data.moves) === canonical(fromJson)
    ? { tree: fromJson }
    : { tree: fromJson, other: data.moves };
}

type Answers = Pick<AuthorDraftPuzzle, 'moves' | 'rightMoves' | 'wrongMoves'> & {
  otherMoves?: VariationMoveNode[];
};

/** Whether two versions of a puzzle hold the same answers, a contradicting second tree included. */
export function sameAnswers(a: Answers, b: Answers): boolean {
  const key = (p: Answers) =>
    canonical([p.moves ?? [], p.rightMoves ?? [], p.wrongMoves ?? [], p.otherMoves ?? []]);
  return key(a) === key(b);
}

/** 'replaced': the ID now belongs to another position, so nothing prepared for the old one fits. */
export type PoolConflict = 'changed' | 'tags' | 'replaced' | 'deleted';

/** Raised instead of overwriting what somebody else did in the meantime. Nothing was written. */
export class PoolConflictError extends Error {
  readonly reason: PoolConflict;
  constructor(reason: PoolConflict) {
    super(`Not saved, the stored problem is no longer the one that was opened (${reason}).`);
    this.name = 'PoolConflictError';
    this.reason = reason;
  }
}

/**
 * The update that replaces only the answers of a stored puzzle. `basedOn` is the version the
 * teacher was looking at, `stored` the one in the database right now (null: deleted).
 */
export function answerUpdate(
  basedOn: AuthorDraftPuzzle & Answers,
  next: AuthorDraftPuzzle,
  stored: (Answers & StoredPosition) | null
): PoolFields {
  if (!stored) throw new PoolConflictError('deleted');
  if (positionKey(basedOn) !== positionKey(stored)) throw new PoolConflictError('replaced');
  if (!sameAnswers(basedOn, stored)) throw new PoolConflictError('changed');
  return answerFields(buildPoolFields({ ...next, moves: next.moves ?? [] }).fields);
}

/**
 * The update for the tags a teacher changed: nothing else, and cleared ones are removed. Another
 * teacher's changes to other tags stay; a different change to the same tag is a conflict.
 */
export function tagUpdate(
  before: AuthorDraftPuzzle,
  after: AuthorDraftPuzzle,
  stored: AuthorDraftPuzzle | null
): PoolFields {
  if (!stored) throw new PoolConflictError('deleted');
  if (positionKey(before) !== positionKey(stored)) throw new PoolConflictError('replaced');
  const from = buildPoolFields(before).fields;
  const to = buildPoolFields(after).fields;
  const now = buildPoolFields(stored).fields;
  const differs = (a: PoolFields, b: PoolFields, name: string) => canonical(a[name]) !== canonical(b[name]);
  const changed = Object.keys({ ...from, ...to }).filter(
    (name) => name !== 'id' && !ANSWER_FIELDS.includes(name) && differs(from, to, name)
  );
  if (changed.some((name) => differs(now, from, name) && differs(now, to, name))) {
    throw new PoolConflictError('tags');
  }
  return Object.fromEntries(changed.map((name) => [name, to[name] ?? REMOVE_FIELD]));
}

export const byteLength = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

type StoredPosition = { boardSize?: unknown; stones?: unknown; toPlay?: unknown };

/** Identifies the problem's position with the side to move; the order of the stones does not matter. */
export function positionKey(puzzle: StoredPosition): string {
  const stones = Array.isArray(puzzle.stones)
    ? (puzzle.stones as Array<Record<string, unknown>>)
    : [];
  return `${puzzle.boardSize}|${puzzle.toPlay}|${stones.map((s) => `${s.color}${s.x},${s.y}`).sort().join(' ')}`;
}

export interface PlannedWrite {
  docId: string;
  title: string;
  fields: PoolFields;
  /** False when a document with this ID is already stored. */
  isNew: boolean;
  /** What the stored document looked like when this was planned; null when there was none. */
  basedOn: string | null;
  bytes: number;
}

export type BatchProblem = {
  docId: string;
  title: string;
  reason: 'invalid' | 'too_large' | 'different_position' | 'duplicate_id' | 'changed_meanwhile';
  detail?: string;
};

/** Raised before anything was written, or with the exact range that was not. */
export class PoolSaveError extends Error {
  /** What was being saved; decides how to go on. */
  action: 'import' | 'level' = 'import';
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

/** Everything in a stored document that a write of `names` relies on or replaces. */
function versionOf(stored: PoolFields, names: readonly string[]): string {
  const seen = [...new Set([...names, ...ANSWER_FIELDS])].sort().map((name) => [name, stored[name]]);
  return canonical([positionKey(stored), seen]);
}

/**
 * Checks a whole import before the first write. A document that already exists under the same ID
 * with ANOTHER position is a different problem: overwriting it would silently change every
 * lecture that uses it. `onUpdate` says what is written to a document that exists.
 */
export function planPoolWrites(
  puzzles: readonly AuthorDraftPuzzle[],
  existing: ReadonlyMap<string, PoolFields>,
  onUpdate: (fields: PoolFields, stored: PoolFields) => PoolFields = mergeFields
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
    const { docId } = built;
    const bytes = byteLength(withoutRemovals(built.fields));
    const stored = existing.get(docId);
    const fields = stored ? onUpdate(built.fields, stored) : built.fields;
    if (planned.has(docId)) problems.push({ docId, title, reason: 'duplicate_id' });
    else if (bytes > MAX_POOL_DOC_BYTES) problems.push({ docId, title, reason: 'too_large' });
    else if (stored && positionKey(stored) !== positionKey(puzzle)) {
      problems.push({ docId, title, reason: 'different_position' });
    }
    const basedOn = stored ? versionOf(stored, Object.keys(fields)) : null;
    planned.set(docId, { docId, title, fields, isNew: !stored, basedOn, bytes });
  }
  if (problems.length > 0) {
    throw new PoolSaveError(`${problems.length} problem(s) cannot be saved; nothing was written.`, {
      problems,
    });
  }
  return [...planned.values()];
}

/**
 * Looks at the stored documents again, inside the transaction that writes them. What somebody
 * else created, changed or deleted since the plan was made is reported, never undone.
 */
export function recheckWrites(
  writes: readonly PlannedWrite[],
  existing: ReadonlyMap<string, PoolFields>
): void {
  const problems = writes
    .filter((w) => {
      const stored = existing.get(w.docId);
      return (stored ? versionOf(stored, Object.keys(w.fields)) : null) !== w.basedOn;
    })
    .map(({ docId, title }) => ({ docId, title, reason: 'changed_meanwhile' as const }));
  if (problems.length > 0) {
    throw new PoolSaveError(`${problems.length} problem(s) were changed during the import.`, { problems });
  }
}

/** Groups writes so that no request exceeds Firestore's limits. */
export function splitIntoBatches(
  writes: readonly PlannedWrite[],
  maxDocs = 100,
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
export async function commitBatches<T extends { docId: string }>(
  batches: readonly T[][],
  commit: (batch: readonly T[]) => Promise<void>,
  onProgress?: (saved: number, total: number) => void,
  action: PoolSaveError['action'] = 'import'
): Promise<number> {
  const all = batches.flat();
  let saved = 0;
  for (const batch of batches) {
    try {
      await commit(batch);
    } catch (err: unknown) {
      const failure = new PoolSaveError(err instanceof Error ? err.message : 'Saving failed.', {
        problems: err instanceof PoolSaveError ? err.problems : [],
        savedCount: saved,
        unsavedIds: all.slice(saved).map((w) => w.docId),
      });
      failure.action = action;
      throw failure;
    }
    saved += batch.length;
    onProgress?.(saved, all.length);
  }
  return saved;
}

/** Message for the person who pressed the button. */
export function describePoolSaveError(err: unknown, locale: 'zh' | 'en' | 'de'): string {
  const pick = (zh: string, en: string, de: string) => ({ zh, en, de })[locale];
  if (err instanceof PoolConflictError) {
    return {
      deleted: pick(
        '没有保存：这道题已被删除。',
        'Not saved: this problem has been deleted.',
        'Nicht gespeichert: Diese Aufgabe wurde inzwischen gelöscht.'
      ),
      replaced: pick(
        '没有保存：这个编号现在是另一道题（棋形不同）。请关闭后重新打开。',
        'Not saved: this ID now belongs to a different position. Please close it and open it again.',
        'Nicht gespeichert: Diese ID gehört jetzt zu einer anderen Stellung. Bitte schließen und neu öffnen.'
      ),
      tags: pick(
        '没有保存：你改的标签刚被别人改成了别的内容。请关闭后重新打开，看过最新标签再改。',
        'Not saved: somebody else has just changed the same tags. Please close and reopen the problem to see them first.',
        'Nicht gespeichert: Dieselben Tags wurden gerade von jemand anderem geändert. Bitte schließen, neu öffnen und prüfen.'
      ),
      changed: pick(
        '没有保存：这道题的答案刚被别人改过。',
        'Not saved: somebody else has just changed the answers of this problem.',
        'Nicht gespeichert: Die Antworten dieser Aufgabe wurden gerade von jemand anderem geändert.'
      ),
    }[err.reason];
  }
  if (!(err instanceof PoolSaveError)) return err instanceof Error ? err.message : String(err);
  if (err.problems.length === 0) {
    const total = err.savedCount + err.unsavedIds.length;
    if (err.action === 'level') {
      return pick(
        `定级中断：共 ${total} 题，已更新 ${err.savedCount} 题，还有 ${err.unsavedIds.length} 题未更新。再点一次同样的定级即可补齐。原因：${err.message}`,
        `Levelling stopped: ${err.savedCount} of ${total} updated, ${err.unsavedIds.length} still missing. Run the same action again to complete it. Reason: ${err.message}`,
        `Einstufung abgebrochen: ${err.savedCount} von ${total} aktualisiert, ${err.unsavedIds.length} fehlen noch. Dieselbe Aktion einfach erneut ausführen. Grund: ${err.message}`
      );
    }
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
    changed_meanwhile: pick(
      '保存期间被别人新建、修改或删除',
      'created, changed or deleted by somebody else while saving',
      'während des Speicherns von jemand anderem angelegt, geändert oder gelöscht'
    ),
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
    : err.problems.some((p) => p.reason === 'changed_meanwhile')
      ? pick(
          '请先在题库里看过这些题，再决定是否重新保存；重新保存会用你的内容覆盖它们。',
          'Look at them in the pool before saving again: saving again replaces them with your version.',
          'Bitte zuerst im Pool ansehen: Erneutes Speichern ersetzt sie durch Ihre Version.'
        )
      : '';
  if (err.savedCount > 0) {
    return pick(
      `保存中断：已存 ${err.savedCount} 题，还有 ${err.unsavedIds.length} 题未存。其中 ${err.problems.length} 题不能保存：${list}${more}。${hint}`,
      `Saving stopped: ${err.savedCount} saved, ${err.unsavedIds.length} not saved. ${err.problems.length} of them cannot be stored: ${list}${more}. ${hint}`,
      `Speichern abgebrochen: ${err.savedCount} gespeichert, ${err.unsavedIds.length} nicht. Davon nicht speicherbar: ${err.problems.length}: ${list}${more}. ${hint}`
    ).trim();
  }
  return pick(
    `没有写入任何题目。有 ${err.problems.length} 题不能保存：${list}${more}。${hint}`,
    `Nothing was saved. ${err.problems.length} problem(s) cannot be stored: ${list}${more}. ${hint}`,
    `Nichts wurde gespeichert. ${err.problems.length} Aufgabe(n) sind nicht speicherbar: ${list}${more}. ${hint}`
  ).trim();
}

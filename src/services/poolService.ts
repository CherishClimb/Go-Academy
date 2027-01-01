import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  where,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import { db } from '../config/firebase';
import type { BookEntry } from '../lib/bookLevels';
import { classifyPoolSection, normalizeDraftPuzzle, normalizeVariationTree } from '../lib/packExport';
import {
  answerFields,
  answerUpdate,
  buildPoolFields,
  byteLength,
  commitBatches,
  MAX_POOL_DOC_BYTES,
  mergeFields,
  planPoolWrites,
  PoolConflictError,
  PoolSaveError,
  readStoredTrees,
  recheckWrites,
  REMOVE_FIELD,
  splitIntoBatches,
  tagUpdate,
  toPoolDocId,
  withoutRemovals,
  type PlannedWrite,
  type PoolFields,
} from '../lib/poolPayload';
import { puzzleHasLevel } from '../lib/puzzleTags';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type {
  PuzzleKind,
  PuzzleLevel,
  PuzzleSourceCategory,
  PuzzleStage,
  VariationMoveNode,
} from '../types/puzzle';

export interface PoolPuzzleDoc extends AuthorDraftPuzzle {
  commercialUse: true;
  createdBy: string;
  updatedBy: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
  /** A second stored tree that contradicts `moves`. Saving the answers once removes it. */
  otherMoves?: VariationMoveNode[];
}

function requireDb() {
  if (!db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env.local and add your Firebase keys.'
    );
  }
  return db;
}

/** Document fields -> Firestore payload for an existing document (removals become deletes). */
function toMergePayload(fields: PoolFields, actorUid: string): Record<string, unknown> {
  return {
    ...Object.fromEntries(
      Object.entries(fields).map(([k, v]) => [k, v === REMOVE_FIELD ? deleteField() : v])
    ),
    updatedBy: actorUid,
    updatedAt: serverTimestamp(),
  };
}

function toCreatePayload(fields: PoolFields, actorUid: string): Record<string, unknown> {
  return {
    ...withoutRemovals(fields),
    createdBy: actorUid,
    updatedBy: actorUid,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

/** Stored documents among `ids` (several small queries instead of one request per document). */
async function fetchExistingDocs(
  ids: readonly string[]
): Promise<Map<string, Record<string, unknown>>> {
  const firestore = requireDb();
  const unique = Array.from(new Set(ids));
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += 30) chunks.push(unique.slice(i, i + 30));
  const found = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < chunks.length; i += 10) {
    const snaps = await Promise.all(
      chunks
        .slice(i, i + 10)
        .map((chunk) =>
          getDocs(query(collection(firestore, 'problemPool'), where(documentId(), 'in', chunk)))
        )
    );
    for (const snap of snaps) for (const d of snap.docs) found.set(d.id, d.data());
  }
  return found;
}

/**
 * Saves (or updates) a single approved puzzle into Firestore problemPool/{puzzleId}.
 */
export async function savePuzzleToPool(
  puzzle: AuthorDraftPuzzle,
  actorUid: string
): Promise<string> {
  const firestore = requireDb();
  const { docId, fields } = buildPoolFields(puzzle);
  if (byteLength(withoutRemovals(fields)) > MAX_POOL_DOC_BYTES) {
    throw new PoolSaveError('The variation tree is too large to store.', {
      problems: [{ docId, title: puzzle.title, reason: 'too_large' }],
    });
  }
  const ref = doc(firestore, 'problemPool', docId);
  await runTransaction(firestore, async (tx) => {
    const existing = await tx.get(ref);
    if (existing.exists()) tx.update(ref, toMergePayload(mergeFields(fields, existing.data()), actorUid));
    else tx.set(ref, toCreatePayload(fields, actorUid));
  });
  return docId;
}

/** Changes part of one stored puzzle and returns it as it is afterwards. */
async function updatePuzzle(
  puzzleId: string,
  actorUid: string,
  plan: (stored: PoolPuzzleDoc | null) => PoolFields
): Promise<PoolPuzzleDoc> {
  const firestore = requireDb();
  const ref = doc(firestore, 'problemPool', toPoolDocId(puzzleId));
  await runTransaction(firestore, async (tx) => {
    const snap = await tx.get(ref);
    const fields = plan(snap.exists() ? mapPoolDoc(snap.id, snap.data()) : null);
    if (byteLength(withoutRemovals(fields)) > MAX_POOL_DOC_BYTES) {
      throw new PoolSaveError('The variation tree is too large to store.', {
        problems: [{ docId: ref.id, title: ref.id, reason: 'too_large' }],
      });
    }
    tx.update(ref, toMergePayload(fields, actorUid));
  });
  const saved = await getDoc(ref);
  if (!saved.exists()) throw new PoolConflictError('deleted');
  return mapPoolDoc(saved.id, saved.data());
}

/**
 * Replaces only the answers. Throws PoolConflictError, without writing, when they are no longer
 * the ones in `basedOn`, which is the version the teacher started from.
 */
export function updatePoolAnswers(
  basedOn: PoolPuzzleDoc,
  next: AuthorDraftPuzzle,
  actorUid: string
): Promise<PoolPuzzleDoc> {
  return updatePuzzle(basedOn.id, actorUid, (stored) => answerUpdate(basedOn, next, stored));
}

/** Writes only the tags that differ between `before` and `after`; the answers are never touched. */
export function updatePoolTags(
  before: PoolPuzzleDoc,
  after: AuthorDraftPuzzle,
  actorUid: string
): Promise<PoolPuzzleDoc> {
  return updatePuzzle(before.id, actorUid, (stored) => {
    if (!stored) throw new PoolConflictError('deleted');
    return tagUpdate(before, after);
  });
}

/** Writes one batch. Every document is read again first, so nothing created meanwhile is lost. */
async function commitRechecked(
  writes: readonly PlannedWrite[],
  actorUid: string,
  onUpdate: (fields: PoolFields, stored: PoolFields) => PoolFields
): Promise<void> {
  const firestore = requireDb();
  await runTransaction(firestore, async (tx) => {
    const refs = writes.map((w) => doc(firestore, 'problemPool', w.docId));
    const snaps = await Promise.all(refs.map((ref) => tx.get(ref)));
    const stored = new Map<string, PoolFields>();
    for (const snap of snaps) if (snap.exists()) stored.set(snap.id, snap.data());
    recheckWrites(writes, stored).forEach(({ docId, fields, isNew }, i) => {
      if (isNew) tx.set(refs[i], toCreatePayload(fields, actorUid));
      else tx.update(refs[i], toMergePayload(onUpdate(fields, stored.get(docId)!), actorUid));
    });
  });
}

/**
 * Saves many puzzles. Everything is checked before the first write (invalid data, size, an ID
 * that already belongs to another position); re-importing keeps who created a puzzle and when.
 * Throws `PoolSaveError` with the exact puzzles concerned.
 */
export async function saveBatchToPool(
  puzzles: readonly AuthorDraftPuzzle[],
  actorUid: string,
  onProgress?: (saved: number, total: number) => void
): Promise<number> {
  if (puzzles.length === 0) return 0;
  const existing = await fetchExistingDocs(puzzles.map((p) => toPoolDocId(String(p.id))));
  const batches = splitIntoBatches(planPoolWrites(puzzles, existing));
  return commitBatches(
    batches,
    (writes) => commitRechecked(writes, actorUid, mergeFields),
    onProgress
  );
}

/**
 * Non-destructively syncs reviewed variation trees (`moves`, `rightMoves`, `wrongMoves`)
 * into existing Firestore problemPool documents without overwriting previously saved tags,
 * level, objective, or title. Creates the full document if the puzzle does not exist yet.
 */
export async function syncVariationsToPool(
  puzzles: readonly AuthorDraftPuzzle[],
  actorUid: string,
  onProgress?: (saved: number, total: number) => void
): Promise<number> {
  if (puzzles.length === 0) return 0;
  const reviewed = puzzles.map((p) => ({
    ...p,
    kind: p.kind ?? ('puzzle' as const),
    status: p.moves && !p.moves.some((n) => n.outcome === 'right') ? ('draft' as const) : ('ready' as const),
  }));
  const existing = await fetchExistingDocs(reviewed.map((p) => toPoolDocId(String(p.id))));
  const batches = splitIntoBatches(planPoolWrites(reviewed, existing));
  return commitBatches(
    batches,
    (writes) =>
      commitRechecked(writes, actorUid, (fields, stored) => mergeFields(answerFields(fields), stored)),
    onProgress
  );
}

function mapPoolDoc(id: string, data: Record<string, unknown>): PoolPuzzleDoc {
  const { tree, other } = readStoredTrees(data);
  const normalized = normalizeDraftPuzzle({ ...data, moves: tree, id });
  let otherMoves: VariationMoveNode[] = [];
  try {
    if (other) otherMoves = normalizeVariationTree(other, normalized.boardSize, 'moves');
  } catch {
    // The second tree is damaged, so the first one is the only candidate left.
  }
  return {
    ...normalized,
    ...(otherMoves.length > 0 ? { otherMoves } : {}),
    commercialUse: true,
    createdBy: typeof data.createdBy === 'string' ? data.createdBy : '',
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : '',
    createdAt: (data.createdAt as Timestamp | null) ?? null,
    updatedAt: (data.updatedAt as Timestamp | null) ?? null,
  };
}

/**
 * Spark-safe on-demand query (getDocs, NEVER full-collection onSnapshot).
 * Uses at most one equality filter in Firestore so zero composite indexes are required;
 * remaining filters & sorting are applied client-side.
 */
export async function queryProblemPool(filters?: {
  kind?: PuzzleKind;
  sourceCategory?: PuzzleSourceCategory;
  level?: PuzzleLevel;
  stage?: PuzzleStage;
  maxResults?: number;
}): Promise<PoolPuzzleDoc[]> {
  const firestore = requireDb();
  const col = collection(firestore, 'problemPool');
  const max = filters?.maxResults ?? 200;

  let q;
  if (filters?.stage) {
    q = query(col, where('stage', '==', filters.stage), limit(max));
  } else if (filters?.kind === 'study') {
    q = query(col, where('kind', '==', 'study'), limit(max));
  } else {
    q = query(col, limit(max));
  }

  const snap = await getDocs(q);
  const items: PoolPuzzleDoc[] = [];
  for (const docSnap of snap.docs) {
    try {
      const mapped = mapPoolDoc(
        docSnap.id,
        docSnap.data() as Record<string, unknown>
      );
      if (filters?.kind && (mapped.kind ?? 'puzzle') !== filters.kind) continue;
      if (
        filters?.sourceCategory &&
        mapped.sourceCategory !== filters.sourceCategory
      ) {
        continue;
      }
      if (filters?.level && !puzzleHasLevel(mapped, filters.level)) continue;
      if (filters?.stage && mapped.stage !== filters.stage) continue;
      items.push(mapped);
    } catch {
      // Skip malformed legacy documents cleanly
    }
  }

  items.sort((a, b) => {
    const aMs = a.updatedAt?.toMillis() ?? a.createdAt?.toMillis() ?? 0;
    const bMs = b.updatedAt?.toMillis() ?? b.createdAt?.toMillis() ?? 0;
    return bMs - aMs;
  });

  return items;
}

/**
 * Lecture-scoped fetch: reads ONLY the exact puzzleIds referenced by a lecture
 * (e.g. 5-15 reads total instead of scanning the entire problem pool).
 */
export async function fetchPuzzlesByIds(
  puzzleIds: readonly string[]
): Promise<PoolPuzzleDoc[]> {
  if (puzzleIds.length === 0) return [];
  const firestore = requireDb();
  const uniqueIds = Array.from(new Set(puzzleIds));

  const snaps = await Promise.all(
    uniqueIds.map((pid) => getDoc(doc(firestore, 'problemPool', pid)))
  );

  const byId = new Map<string, PoolPuzzleDoc>();
  for (const snap of snaps) {
    if (!snap.exists()) continue;
    try {
      byId.set(
        snap.id,
        mapPoolDoc(snap.id, snap.data() as Record<string, unknown>)
      );
    } catch {
      // Ignore malformed docs
    }
  }

  return puzzleIds
    .map((pid) => byId.get(pid))
    .filter((item): item is PoolPuzzleDoc => item !== undefined);
}

export async function deletePuzzleFromPool(puzzleId: string): Promise<void> {
  const firestore = requireDb();
  await deleteDoc(doc(firestore, 'problemPool', toPoolDocId(puzzleId)));
}

/**
 * Deletes an arbitrary list of problemPool documents in safe batches of 400.
 */
export async function deletePuzzlesBatchFromPool(
  puzzleIds: readonly string[]
): Promise<number> {
  const uniqueIds = Array.from(
    new Set(puzzleIds.map((id) => toPoolDocId(id)).filter(Boolean))
  );
  if (uniqueIds.length === 0) return 0;
  const firestore = requireDb();
  const CHUNK = 400;
  let deleted = 0;
  for (let i = 0; i < uniqueIds.length; i += CHUNK) {
    const slice = uniqueIds.slice(i, i + CHUNK);
    const batch = writeBatch(firestore);
    for (const docId of slice) {
      batch.delete(doc(firestore, 'problemPool', docId));
      deleted += 1;
    }
    await batch.commit();
  }
  return deleted;
}

async function bookDocs(collectionId: string) {
  const snap = await getDocs(
    query(
      collection(requireDb(), 'problemPool'),
      where('collectionId', '==', collectionId)
    )
  );
  return snap.docs;
}

/**
 * Every problem of a book, whatever filters are active on screen. Problems without a book
 * (`classical-misc`) have no ID to search for, so for them the whole pool is read once.
 */
export async function fetchBookPuzzles(collectionId: string): Promise<BookEntry[]> {
  if (collectionId === 'classical-misc') {
    const all = await queryProblemPool({ kind: 'puzzle', maxResults: 10000 });
    return all.filter((p) => !p.collectionId && classifyPoolSection(p) === 'classical');
  }
  return (await bookDocs(collectionId)).map((d) => {
    const { title, collectionIndex } = d.data();
    return {
      id: d.id,
      title: String(title ?? ''),
      ...(typeof collectionIndex === 'number' ? { collectionIndex } : {}),
    };
  });
}

/**
 * Deletes EVERY puzzle belonging to a classical book pack (`collectionId`),
 * querying Firestore directly so no puzzle is missed by client-side filters or pagination caps.
 */
export async function deleteClassicalBookFromPool(
  collectionId: string,
  fallbackIds: readonly string[] = []
): Promise<{ deletedCount: number; deletedIds: string[] }> {
  const idSet = new Set<string>(fallbackIds.map((id) => toPoolDocId(id)).filter(Boolean));
  const cleanColId = collectionId.trim();
  if (cleanColId && cleanColId !== 'classical-misc') {
    for (const d of await bookDocs(cleanColId)) idSet.add(d.id);
  }
  const allIds = Array.from(idSet);
  const deletedCount = await deletePuzzlesBatchFromPool(allIds);
  return { deletedCount, deletedIds: allIds };
}

/**
 * Fast batch level update for classical book packs in Firestore problemPool
 * (updates ONLY `level`, `levels`, `updatedBy`, `updatedAt` in chunks of 400).
 */
export async function batchUpdatePoolLevels(
  updates: ReadonlyArray<{ id: string; levels: readonly PuzzleLevel[] }>,
  actorUid: string
): Promise<number> {
  if (updates.length === 0) return 0;
  const firestore = requireDb();
  const writes = updates.map((u) => ({ docId: toPoolDocId(u.id), levels: u.levels }));
  const batches: (typeof writes)[] = [];
  for (let i = 0; i < writes.length; i += 400) batches.push(writes.slice(i, i + 400));
  return commitBatches(
    batches,
    async (slice) => {
      const batch = writeBatch(firestore);
      for (const { docId, levels } of slice) {
        const cleanLevels: PuzzleLevel[] = levels.length > 0 ? [...levels] : ['1d-3d'];
        batch.update(doc(firestore, 'problemPool', docId), {
          level: cleanLevels[0],
          levels: cleanLevels,
          updatedBy: actorUid,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    },
    undefined,
    'level'
  );
}

/**
 * Fetches approved problemPool puzzles that originated from a specific sourceGame filename
 * (single equality filter — zero composite index needed, Spark-friendly).
 */
export async function queryPoolPuzzlesBySourceGame(
  sourceGame: string
): Promise<PoolPuzzleDoc[]> {
  const clean = sourceGame.trim();
  if (!clean) return [];
  const firestore = requireDb();
  const col = collection(firestore, 'problemPool');
  const candidates = new Set<string>([clean]);
  const base = clean.replace(/^.*[/\\]/, '');
  candidates.add(base);
  if (!base.toLowerCase().endsWith('.sgf')) {
    candidates.add(`${base}.sgf`);
  }

  const snaps = await Promise.all(
    Array.from(candidates).map((name) =>
      getDocs(query(col, where('sourceGame', '==', name)))
    )
  );
  const byId = new Map<string, PoolPuzzleDoc>();
  for (const snap of snaps) {
    for (const d of snap.docs) {
      if (byId.has(d.id)) continue;
      try {
        byId.set(d.id, mapPoolDoc(d.id, d.data() as Record<string, unknown>));
      } catch {
        // Ignore malformed docs
      }
    }
  }
  return Array.from(byId.values());
}

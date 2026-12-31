import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  where,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import { db } from '../config/firebase';
import { normalizeDraftPuzzle } from '../lib/packExport';
import { puzzleHasLevel } from '../lib/puzzleTags';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type {
  PuzzleKind,
  PuzzleLevel,
  PuzzleSourceCategory,
  PuzzleStage,
} from '../types/puzzle';

export interface PoolPuzzleDoc extends AuthorDraftPuzzle {
  commercialUse: true;
  createdBy: string;
  updatedBy: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

function requireDb() {
  if (!db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env.local and add your Firebase keys.'
    );
  }
  return db;
}

/**
 * Firestore document IDs cannot contain '/'. Keep IDs readable and deterministic.
 */
export function toPoolDocId(puzzleId: string): string {
  return puzzleId.trim().replace(/[/#?]+/g, '_');
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(stripUndefined) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return value;
}

function getMoveTreeMaxDepth(nodes: unknown): number {
  if (!Array.isArray(nodes) || nodes.length === 0) return 0;
  let max = 0;
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    const d = 1 + getMoveTreeMaxDepth((n as { children?: unknown }).children);
    if (d > max) max = d;
  }
  return max;
}

function buildPoolPayload(
  puzzle: AuthorDraftPuzzle,
  actorUid: string
): { docId: string; payload: Record<string, unknown> } {
  const normalized = normalizeDraftPuzzle({
    ...puzzle,
    id: toPoolDocId(puzzle.id),
    status: puzzle.status ?? 'ready',
  });
  const clean = stripUndefined(normalized) as unknown as Record<string, unknown>;
  // Firestore enforces a hard 20-level nesting limit on maps/arrays.
  // Each ply in `moves` adds 2 nesting levels (`children` array + node object),
  // so trees > 8 plies are transparently stored in `movesJson` (depth 1, unlimited plies!)
  // and restored back to `moves` in `mapPoolDoc`.
  if (Array.isArray(clean.moves) && getMoveTreeMaxDepth(clean.moves) > 8) {
    clean.movesJson = JSON.stringify(clean.moves);
    delete clean.moves;
  }
  return {
    docId: normalized.id,
    payload: {
      ...clean,
      commercialUse: true,
      createdBy: actorUid,
      updatedBy: actorUid,
      updatedAt: serverTimestamp(),
    },
  };
}

/**
 * Saves (or updates) a single approved puzzle into Firestore problemPool/{puzzleId}.
 */
export async function savePuzzleToPool(
  puzzle: AuthorDraftPuzzle,
  actorUid: string
): Promise<string> {
  const firestore = requireDb();
  const { docId, payload } = buildPoolPayload(puzzle, actorUid);
  const ref = doc(firestore, 'problemPool', docId);
  const existing = await getDoc(ref);

  if (existing.exists()) {
    const prevCreatedBy = existing.data().createdBy;
    await setDoc(
      ref,
      {
        ...payload,
        createdBy: typeof prevCreatedBy === 'string' ? prevCreatedBy : actorUid,
      },
      { merge: true }
    );
  } else {
    await setDoc(ref, {
      ...payload,
      createdAt: serverTimestamp(),
    });
  }
  return docId;
}

/**
 * Batch-syncs multiple puzzles into Firestore problemPool with dual safety caps
 * (<= 250 docs AND <= 4 MiB serialized bytes per batch) so huge classical books
 * never hit Firestore's 10 MiB batch request limit.
 */
export async function saveBatchToPool(
  puzzles: readonly AuthorDraftPuzzle[],
  actorUid: string
): Promise<number> {
  if (puzzles.length === 0) return 0;
  const firestore = requireDb();

  const MAX_DOCS_PER_BATCH = 250;
  const MAX_BYTES_PER_BATCH = 4 * 1024 * 1024;
  let saved = 0;
  let batch = writeBatch(firestore);
  let batchCount = 0;
  let batchBytes = 0;

  async function flush() {
    if (batchCount === 0) return;
    await batch.commit();
    saved += batchCount;
    batch = writeBatch(firestore);
    batchCount = 0;
    batchBytes = 0;
  }

  for (const puzzle of puzzles) {
    const { docId, payload } = buildPoolPayload(puzzle, actorUid);
    const estBytes = JSON.stringify(payload).length * 2 + 512;
    if (
      batchCount > 0 &&
      (batchCount >= MAX_DOCS_PER_BATCH ||
        batchBytes + estBytes > MAX_BYTES_PER_BATCH)
    ) {
      await flush();
    }
    batch.set(
      doc(firestore, 'problemPool', docId),
      {
        ...payload,
        createdAt: serverTimestamp(),
      },
      { merge: true }
    );
    batchCount += 1;
    batchBytes += estBytes;
  }
  await flush();
  return saved;
}

/**
 * Non-destructively syncs reviewed variation trees (`moves`, `rightMoves`, `wrongMoves`)
 * into existing Firestore problemPool documents without overwriting previously saved tags,
 * level, objective, or title. Creates the full document if the puzzle does not exist yet.
 */
export async function syncVariationsToPool(
  puzzles: readonly AuthorDraftPuzzle[],
  actorUid: string
): Promise<number> {
  if (puzzles.length === 0) return 0;
  const firestore = requireDb();

  let synced = 0;
  const CHUNK_SIZE = 200;
  for (let i = 0; i < puzzles.length; i += CHUNK_SIZE) {
    const chunk = puzzles.slice(i, i + CHUNK_SIZE);
    const existingSnaps = await Promise.all(
      chunk.map((p) => getDoc(doc(firestore, 'problemPool', toPoolDocId(p.id))))
    );

    const batch = writeBatch(firestore);
    chunk.forEach((puzzle, idx) => {
      const { docId, payload } = buildPoolPayload(
        { ...puzzle, kind: puzzle.kind ?? 'puzzle', status: 'ready' },
        actorUid
      );
      const ref = doc(firestore, 'problemPool', docId);
      if (existingSnaps[idx].exists()) {
        const patch: Record<string, unknown> = {
          updatedBy: actorUid,
          updatedAt: serverTimestamp(),
        };
        if (payload.moves !== undefined) patch.moves = payload.moves;
        if (payload.rightMoves !== undefined) patch.rightMoves = payload.rightMoves;
        if (payload.wrongMoves !== undefined) patch.wrongMoves = payload.wrongMoves;
        batch.set(ref, patch, { merge: true });
      } else {
        batch.set(
          ref,
          {
            ...payload,
            createdAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
      synced += 1;
    });
    await batch.commit();
  }
  return synced;
}

function mapPoolDoc(id: string, data: Record<string, unknown>): PoolPuzzleDoc {
  let hydrated: Record<string, unknown> = data;
  if (
    !Array.isArray(data.moves) &&
    typeof data.movesJson === 'string' &&
    data.movesJson.trim().startsWith('[')
  ) {
    try {
      const parsedMoves = JSON.parse(data.movesJson);
      if (Array.isArray(parsedMoves)) {
        hydrated = { ...data, moves: parsedMoves };
      }
    } catch {
      // ignore corrupted movesJson
    }
  }
  const normalized = normalizeDraftPuzzle({ ...hydrated, id });
  return {
    ...normalized,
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

/**
 * Deletes EVERY puzzle belonging to a classical book pack (`collectionId`),
 * querying Firestore directly so no puzzle is missed by client-side filters or pagination caps.
 */
export async function deleteClassicalBookFromPool(
  collectionId: string,
  fallbackIds: readonly string[] = []
): Promise<{ deletedCount: number; deletedIds: string[] }> {
  const firestore = requireDb();
  const idSet = new Set<string>(fallbackIds.map((id) => toPoolDocId(id)).filter(Boolean));
  const cleanColId = collectionId.trim();
  if (cleanColId && cleanColId !== 'classical-misc') {
    const snap = await getDocs(
      query(
        collection(firestore, 'problemPool'),
        where('collectionId', '==', cleanColId)
      )
    );
    for (const d of snap.docs) {
      idSet.add(d.id);
    }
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
  const CHUNK = 400;
  let updated = 0;

  for (let i = 0; i < updates.length; i += CHUNK) {
    const slice = updates.slice(i, i + CHUNK);
    const batch = writeBatch(firestore);
    for (const item of slice) {
      const cleanLevels: PuzzleLevel[] =
        item.levels.length > 0 ? [...item.levels] : ['1d-3d'];
      batch.set(
        doc(firestore, 'problemPool', toPoolDocId(item.id)),
        {
          level: cleanLevels[0],
          levels: cleanLevels,
          updatedBy: actorUid,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      updated += 1;
    }
    await batch.commit();
  }
  return updated;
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

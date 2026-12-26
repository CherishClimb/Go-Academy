import {
  doc,
  getDoc,
  serverTimestamp,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import { db } from '../config/firebase';

export interface OriginalGameEntry {
  gameKey: string;
  fileName: string;
  sgf: string;
  boardSize?: number;
  blackName?: string;
  whiteName?: string;
  result?: string;
}

export interface OriginalGameDoc extends OriginalGameEntry {
  updatedBy: string;
  updatedAt: Timestamp | null;
}

const memoryCache = new Map<string, OriginalGameDoc | null>();

function requireDb() {
  if (!db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env.local and add your Firebase keys.'
    );
  }
  return db;
}

/**
 * Deterministic Firestore document ID for an original game filename.
 * Strips directory path & trailing .sgf, lowercases, and replaces forbidden '/' '#' '?' characters.
 */
export function toOriginalGameKey(rawName: string): string {
  const base = rawName.replace(/^.*[/\\]/, '').trim().toLowerCase();
  const stem = base.endsWith('.sgf') ? base.slice(0, -4) : base;
  const clean = stem.replace(/[/#?\\]+/g, '_').trim();
  return clean || 'unknown_game';
}

/**
 * Parses a Colab-generated `original_games_*.json` bundle into OriginalGameEntry[].
 * Supports `{ schemaVersion: 1, games: [...] }` or a raw array of `{ fileName, sgf }`.
 */
export function parseOriginalGamesBundle(rawText: string): OriginalGameEntry[] {
  const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { games?: unknown }).games)
      ? (parsed as { games: unknown[] }).games
      : null;

  if (!rawList || rawList.length === 0) {
    throw new Error(
      'Expected an original_games_*.json bundle with a non-empty games array.'
    );
  }

  const out: OriginalGameEntry[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const fileName =
      typeof obj.fileName === 'string' && obj.fileName.trim()
        ? obj.fileName.trim()
        : typeof obj.sourceGame === 'string' && obj.sourceGame.trim()
          ? obj.sourceGame.trim()
          : '';
    const sgf = typeof obj.sgf === 'string' ? obj.sgf.trim() : '';
    if (!fileName || !sgf) continue;

    out.push({
      gameKey: toOriginalGameKey(fileName),
      fileName,
      sgf,
      boardSize:
        typeof obj.boardSize === 'number' && Number.isInteger(obj.boardSize)
          ? obj.boardSize
          : undefined,
      blackName: typeof obj.blackName === 'string' ? obj.blackName : undefined,
      whiteName: typeof obj.whiteName === 'string' ? obj.whiteName : undefined,
      result: typeof obj.result === 'string' ? obj.result : undefined,
    });
  }

  if (out.length === 0) {
    throw new Error('No valid original SGF entries found in JSON bundle.');
  }
  return out;
}

/**
 * Persists a batch of original SGF records to Firestore `originalGames/{gameKey}`
 * (1 small doc per game, zero duplication across multiple puzzles from the same game).
 */
export async function saveOriginalGamesBatch(
  entries: readonly OriginalGameEntry[],
  actorUid: string
): Promise<number> {
  if (entries.length === 0) return 0;
  const firestore = requireDb();

  let saved = 0;
  const CHUNK_SIZE = 200;
  for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
    const chunk = entries.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(firestore);
    for (const entry of chunk) {
      const key = entry.gameKey || toOriginalGameKey(entry.fileName);
      const payload: Record<string, unknown> = {
        gameKey: key,
        fileName: entry.fileName,
        sgf: entry.sgf,
        updatedBy: actorUid,
        updatedAt: serverTimestamp(),
      };
      if (entry.boardSize !== undefined) payload.boardSize = entry.boardSize;
      if (entry.blackName) payload.blackName = entry.blackName;
      if (entry.whiteName) payload.whiteName = entry.whiteName;
      if (entry.result) payload.result = entry.result;

      batch.set(doc(firestore, 'originalGames', key), payload, { merge: true });
      memoryCache.set(key, {
        ...entry,
        gameKey: key,
        updatedBy: actorUid,
        updatedAt: null,
      });
      saved += 1;
    }
    await batch.commit();
  }
  return saved;
}

/**
 * Fetches a single original SGF by its `sourceGame` filename (cached in memory so
 * viewing multiple puzzles from the same game costs only 1 Firestore read total).
 */
export async function fetchOriginalGame(
  sourceGame: string
): Promise<OriginalGameDoc | null> {
  const key = toOriginalGameKey(sourceGame);
  if (memoryCache.has(key)) {
    return memoryCache.get(key) ?? null;
  }
  const firestore = requireDb();
  const snap = await getDoc(doc(firestore, 'originalGames', key));
  if (!snap.exists()) {
    memoryCache.set(key, null);
    return null;
  }
  const data = snap.data() as Record<string, unknown>;
  const result: OriginalGameDoc = {
    gameKey: snap.id,
    fileName: typeof data.fileName === 'string' ? data.fileName : sourceGame,
    sgf: typeof data.sgf === 'string' ? data.sgf : '',
    boardSize:
      typeof data.boardSize === 'number' ? data.boardSize : undefined,
    blackName: typeof data.blackName === 'string' ? data.blackName : undefined,
    whiteName: typeof data.whiteName === 'string' ? data.whiteName : undefined,
    result: typeof data.result === 'string' ? data.result : undefined,
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : '',
    updatedAt: (data.updatedAt as Timestamp | null) ?? null,
  };
  memoryCache.set(key, result);
  return result;
}

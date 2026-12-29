import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import { auth, db } from '../config/firebase';
import { SCALE_CONFIG } from '../config/scaleConfig';
import { parseSgf } from '../lib/sgf';

export type OriginalGameCategory = 'student' | 'pro' | 'teacher';

export interface OriginalGameEntry {
  gameKey: string;
  fileName: string;
  sgf: string;
  /** Defaults to 'pro' for historical Colab pro-game batches when omitted. */
  category?: OriginalGameCategory;
  boardSize?: number;
  blackName?: string;
  whiteName?: string;
  result?: string;
  event?: string;
  date?: string;
  notes?: string;
  tags?: string[];
}

export interface OriginalGameDoc extends OriginalGameEntry {
  category: OriginalGameCategory;
  updatedBy: string;
  updatedAt: Timestamp | null;
}

const memoryCache = new Map<string, OriginalGameDoc | null>();
let cacheOwnerUid: string | null = null;

/** Clears staff-populated SGF memory cache on sign-out / user switch (Codex M6). */
export function clearOriginalGameCache(): void {
  memoryCache.clear();
  cacheOwnerUid = null;
}

function ensureCacheBelongsToCurrentUser(): void {
  const currentUid = auth?.currentUser?.uid ?? null;
  if (currentUid !== cacheOwnerUid) {
    memoryCache.clear();
    cacheOwnerUid = currentUid;
  }
}

function requireDb() {
  if (!db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env.local and add your Firebase keys.'
    );
  }
  return db;
}

function shortHashHex(input: string): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0').slice(0, 6);
}

/**
 * Deterministic Firestore document ID for an original game filename.
 * Preserves legacy base-stem lookup when called without `sgfContent`; when `sgfContent`
 * is provided during import, appends a 6-char content hash if the stem includes a path or
 * collides with different content so distinct SGFs never silently overwrite each other (Codex P0-04).
 */
export function toOriginalGameKey(rawName: string, sgfContent?: string): string {
  const normalized = rawName.trim();
  const base = normalized.replace(/^.*[/\\]/, '').trim().toLowerCase();
  const stem = base.endsWith('.sgf') ? base.slice(0, -4) : base;
  const clean = stem.replace(/[/#?\\]+/g, '_').trim() || 'unknown_game';
  if (sgfContent) {
    const contentSig = shortHashHex(`${normalized.toLowerCase()}|${sgfContent.trim()}`);
    return `${clean}_${contentSig}`;
  }
  return clean;
}

/**
 * Analysis document ID inside `gameAnalyses/{id}` for an Original Game Library entry.
 * Prefixed with `orig_` so it never collides with live student `games/{gameId}`.
 */
export function toOriginalAnalysisId(gameKey: string): string {
  return `orig_${gameKey}`;
}

function normalizeCategory(raw: unknown): OriginalGameCategory {
  if (raw === 'student' || raw === 'teacher' || raw === 'pro') {
    return raw;
  }
  return 'pro';
}

function extractSgfHeaderProp(sgf: string, prop: string): string | undefined {
  // SGF root properties live near the start of the file; slicing keeps listing 500+ games instant
  const head = sgf.length > 2500 ? sgf.slice(0, 2500) : sgf;
  const re = new RegExp(`(?:^|[;\\s\\]])` + prop + `\\[((?:\\\\.|[^\\]])*)\\]`);
  const m = head.match(re);
  const val = m?.[1]?.replace(/\\(.)/g, '$1').trim();
  return val || undefined;
}

function extractPlayersFromFileName(
  fileName: string
): { blackName?: string; whiteName?: string } {
  const stem = fileName
    .replace(/^.*[/\\]/, '')
    .replace(/\.sgf$/i, '')
    .replace(/__[A-Za-z0-9_-]{6,}$/, '')
    .trim();

  // Fox Weiqi style: `[6Xavi]vs[楚梦弈智88]1747599152030032795`
  const bracketMatch = stem.match(/\[([^\]]+)\]\s*vs\.?\s*\[([^\]]+)\]/i);
  if (bracketMatch) {
    return {
      blackName: bracketMatch[1].trim() || undefined,
      whiteName: bracketMatch[2].trim() || undefined,
    };
  }

  // Standard export style: `2026-12-27_Black_vs_White` or `Black vs White`
  const cleaned = stem.replace(/^\d{4}[-_.]\d{1,2}[-_.]\d{1,2}[\s_-]+/, '');
  const vsMatch = cleaned.match(/^(.+?)(?:[\s_-]+vs\.?[\s_-]+)(.+?)$/i);
  if (vsMatch) {
    const b = vsMatch[1].replace(/[_]+/g, ' ').trim();
    const w = vsMatch[2].replace(/[_]+/g, ' ').trim();
    if (b && w) return { blackName: b, whiteName: w };
  }
  return {};
}

function formatEventFromSgfHead(sgf: string): string | undefined {
  const ev = extractSgfHeaderProp(sgf, 'EV');
  const ro = extractSgfHeaderProp(sgf, 'RO');
  if (ev) {
    if (ro && !ev.toLowerCase().includes(ro.toLowerCase())) {
      return `${ev} · ${ro}`;
    }
    return ev;
  }
  const gn = extractSgfHeaderProp(sgf, 'GN');
  if (gn && !/\.sgf$/i.test(gn) && !/^(go game|untitled)$/i.test(gn)) {
    return gn;
  }
  return undefined;
}

/**
 * Extracts clean metadata (players, result, boardSize, event, date) from a raw SGF string.
 */
export function extractSgfMetadata(
  sgf: string,
  fileName: string,
  category: OriginalGameCategory = 'pro'
): OriginalGameEntry {
  let boardSize: number | undefined;
  let blackName: string | undefined;
  let whiteName: string | undefined;
  let result: string | undefined;
  let event: string | undefined;
  let date: string | undefined;

  try {
    const parsed = parseSgf(sgf);
    boardSize = parsed.metadata.boardSize;
    blackName = parsed.metadata.blackName || undefined;
    whiteName = parsed.metadata.whiteName || undefined;
    result = parsed.metadata.result || undefined;
    const rootProps = parsed.tree.nodes[parsed.tree.rootNodeId]?.sgfProperties;
    const ev = rootProps?.EV?.[0]?.trim();
    const ro = rootProps?.RO?.[0]?.trim();
    const gn = rootProps?.GN?.[0]?.trim();
    if (ev) {
      event = ro && !ev.toLowerCase().includes(ro.toLowerCase()) ? `${ev} · ${ro}` : ev;
    } else if (gn && !/\.sgf$/i.test(gn) && !/^(go game|untitled)$/i.test(gn)) {
      event = gn;
    }
    date = rootProps?.DT?.[0]?.trim() || undefined;
  } catch {
    // Fallback regex extraction for loose SGF headers
    const szRaw = extractSgfHeaderProp(sgf, 'SZ');
    if (szRaw) {
      const n = Number.parseInt(szRaw, 10);
      if (Number.isInteger(n) && n >= 2 && n <= 19) boardSize = n;
    }
    blackName = extractSgfHeaderProp(sgf, 'PB');
    whiteName = extractSgfHeaderProp(sgf, 'PW');
    result = extractSgfHeaderProp(sgf, 'RE');
    event = formatEventFromSgfHead(sgf);
    date = extractSgfHeaderProp(sgf, 'DT');
  }

  if (!blackName || !whiteName) {
    const fromName = extractPlayersFromFileName(fileName);
    if (!blackName && fromName.blackName) blackName = fromName.blackName;
    if (!whiteName && fromName.whiteName) whiteName = fromName.whiteName;
  }

  return {
    gameKey: toOriginalGameKey(fileName, sgf),
    fileName,
    sgf: sgf.trim(),
    category,
    boardSize,
    blackName,
    whiteName,
    result,
    event,
    date,
  };
}

function mapOriginalGameDoc(
  id: string,
  data: Record<string, unknown>,
  fallbackFileName?: string
): OriginalGameDoc {
  const fileName =
    typeof data.fileName === 'string' && data.fileName.trim()
      ? data.fileName
      : fallbackFileName || id;
  const sgf = typeof data.sgf === 'string' ? data.sgf : '';

  let boardSize =
    typeof data.boardSize === 'number' ? data.boardSize : undefined;
  let blackName =
    typeof data.blackName === 'string' && data.blackName.trim()
      ? data.blackName.trim()
      : undefined;
  let whiteName =
    typeof data.whiteName === 'string' && data.whiteName.trim()
      ? data.whiteName.trim()
      : undefined;
  let result =
    typeof data.result === 'string' && data.result.trim()
      ? data.result.trim()
      : undefined;
  let event =
    typeof data.event === 'string' && data.event.trim()
      ? data.event.trim()
      : undefined;
  let date =
    typeof data.date === 'string' && data.date.trim()
      ? data.date.trim()
      : undefined;

  // Backfill metadata on the fly for older originalGames docs that only stored raw SGF
  if (sgf) {
    if (boardSize === undefined) {
      const szRaw = extractSgfHeaderProp(sgf, 'SZ');
      if (szRaw) {
        const n = Number.parseInt(szRaw, 10);
        if (Number.isInteger(n) && n >= 2 && n <= 19) boardSize = n;
      }
    }
    if (!blackName) blackName = extractSgfHeaderProp(sgf, 'PB');
    if (!whiteName) whiteName = extractSgfHeaderProp(sgf, 'PW');
    if (!result) result = extractSgfHeaderProp(sgf, 'RE');
    if (!event) event = formatEventFromSgfHead(sgf);
    if (!date) date = extractSgfHeaderProp(sgf, 'DT');
  }
  if (!blackName || !whiteName) {
    const fromName = extractPlayersFromFileName(fileName);
    if (!blackName && fromName.blackName) blackName = fromName.blackName;
    if (!whiteName && fromName.whiteName) whiteName = fromName.whiteName;
  }

  return {
    gameKey: id,
    fileName,
    sgf,
    category: normalizeCategory(data.category),
    boardSize,
    blackName,
    whiteName,
    result,
    event,
    date,
    notes: typeof data.notes === 'string' ? data.notes : undefined,
    tags: Array.isArray(data.tags)
      ? data.tags.filter((v): v is string => typeof v === 'string')
      : undefined,
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : '',
    updatedAt: (data.updatedAt as Timestamp | null) ?? null,
  };
}

/**
 * Parses a Colab-generated `original_games_*.json` bundle into OriginalGameEntry[].
 * Supports `{ schemaVersion: 1, games: [...] }` or a raw array of `{ fileName, sgf }`.
 */
export function parseOriginalGamesBundle(
  rawText: string,
  defaultCategory: OriginalGameCategory = 'pro'
): OriginalGameEntry[] {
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

    const extracted = extractSgfMetadata(
      sgf,
      fileName,
      obj.category === 'student' || obj.category === 'teacher' || obj.category === 'pro'
        ? obj.category
        : defaultCategory
    );

    out.push({
      ...extracted,
      boardSize:
        typeof obj.boardSize === 'number' && Number.isInteger(obj.boardSize)
          ? obj.boardSize
          : extracted.boardSize,
      blackName:
        typeof obj.blackName === 'string' && obj.blackName.trim()
          ? obj.blackName.trim()
          : extracted.blackName,
      whiteName:
        typeof obj.whiteName === 'string' && obj.whiteName.trim()
          ? obj.whiteName.trim()
          : extracted.whiteName,
      result:
        typeof obj.result === 'string' && obj.result.trim()
          ? obj.result.trim()
          : extracted.result,
      event:
        typeof obj.event === 'string' && obj.event.trim()
          ? obj.event.trim()
          : extracted.event,
      date:
        typeof obj.date === 'string' && obj.date.trim()
          ? obj.date.trim()
          : extracted.date,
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

  // Split by BOTH doc count (<= 100) AND payload byte budget (<= 4 MiB) so large SGF batches never hit Firestore's 10 MiB limit (Scale Foundation).
  const chunks: OriginalGameEntry[][] = [];
  let currentChunk: OriginalGameEntry[] = [];
  let currentBytes = 0;
  for (const entry of entries) {
    const entryBytes = entry.sgf.length * 2 + 1024;
    if (
      currentChunk.length > 0 &&
      (currentChunk.length >= SCALE_CONFIG.SGF_BATCH_MAX_DOCS ||
        currentBytes + entryBytes > SCALE_CONFIG.SGF_BATCH_MAX_BYTES)
    ) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentBytes = 0;
    }
    currentChunk.push(entry);
    currentBytes += entryBytes;
  }
  if (currentChunk.length > 0) chunks.push(currentChunk);

  let saved = 0;
  for (const chunk of chunks) {
    const batch = writeBatch(firestore);
    const committedCacheEntries: Array<[string, OriginalGameDoc]> = [];
    for (const entry of chunk) {
      const legacyKey = toOriginalGameKey(entry.fileName);
      const hashedKey = toOriginalGameKey(entry.fileName, entry.sgf);
      // Avoid legacy basename collisions when distinct SGF content shares a filename (Codex M4)
      const key =
        entry.gameKey && entry.gameKey !== legacyKey
          ? entry.gameKey
          : hashedKey;
      const category = normalizeCategory(entry.category);
      const payload: Record<string, unknown> = {
        gameKey: key,
        legacyKey,
        fileName: entry.fileName,
        sgf: entry.sgf,
        category,
        updatedBy: actorUid,
        updatedAt: serverTimestamp(),
      };
      if (entry.boardSize !== undefined) payload.boardSize = entry.boardSize;
      if (entry.blackName) payload.blackName = entry.blackName;
      if (entry.whiteName) payload.whiteName = entry.whiteName;
      if (entry.result) payload.result = entry.result;
      if (entry.event) payload.event = entry.event;
      if (entry.date) payload.date = entry.date;
      if (entry.notes) payload.notes = entry.notes;
      if (entry.tags && entry.tags.length > 0) payload.tags = entry.tags;

      batch.set(doc(firestore, 'originalGames', key), payload, { merge: true });
      committedCacheEntries.push([
        key,
        {
          ...entry,
          gameKey: key,
          category,
          updatedBy: actorUid,
          updatedAt: null,
        },
      ]);
      saved += 1;
    }
    await batch.commit();
    // Only populate in-memory cache AFTER Firestore commit succeeds (Codex P1-14)
    ensureCacheBelongsToCurrentUser();
    for (const [k, v] of committedCacheEntries) {
      memoryCache.set(k, v);
    }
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
  ensureCacheBelongsToCurrentUser();
  const key = toOriginalGameKey(sourceGame);
  if (memoryCache.has(key)) {
    return memoryCache.get(key) ?? null;
  }
  const firestore = requireDb();
  const snap = await getDoc(doc(firestore, 'originalGames', key));
  if (snap.exists()) {
    const result = mapOriginalGameDoc(
      snap.id,
      snap.data() as Record<string, unknown>,
      sourceGame
    );
    memoryCache.set(key, result);
    memoryCache.set(result.gameKey, result);
    return result;
  }
  // Fallback lookup for content-hashed imports that share the same legacy basename (Codex M4)
  const fallbackSnap = await getDocs(
    query(collection(firestore, 'originalGames'), where('legacyKey', '==', key), limit(1))
  );
  if (fallbackSnap.empty) {
    memoryCache.set(key, null);
    return null;
  }
  const d = fallbackSnap.docs[0];
  const result = mapOriginalGameDoc(
    d.id,
    d.data() as Record<string, unknown>,
    sourceGame
  );
  memoryCache.set(key, result);
  memoryCache.set(result.gameKey, result);
  return result;
}

/**
 * Fetches a single original SGF directly by its Firestore `gameKey`.
 */
export async function fetchOriginalGameByKey(
  gameKey: string
): Promise<OriginalGameDoc | null> {
  ensureCacheBelongsToCurrentUser();
  const key = gameKey.trim();
  if (!key) return null;
  if (memoryCache.has(key)) {
    return memoryCache.get(key) ?? null;
  }
  const firestore = requireDb();
  const snap = await getDoc(doc(firestore, 'originalGames', key));
  if (!snap.exists()) {
    memoryCache.set(key, null);
    return null;
  }
  const result = mapOriginalGameDoc(
    snap.id,
    snap.data() as Record<string, unknown>
  );
  memoryCache.set(key, result);
  return result;
}

/**
 * Spark-safe on-demand list of all original games in the academy library (teachers & admins only).
 */
export async function listOriginalGames(): Promise<OriginalGameDoc[]> {
  ensureCacheBelongsToCurrentUser();
  const firestore = requireDb();
  const snap = await getDocs(collection(firestore, 'originalGames'));
  const list: OriginalGameDoc[] = [];
  for (const d of snap.docs) {
    const mapped = mapOriginalGameDoc(d.id, d.data() as Record<string, unknown>);
    memoryCache.set(mapped.gameKey, mapped);
    list.push(mapped);
  }
  return list.sort((a, b) => {
    const ta = a.updatedAt?.toMillis() ?? 0;
    const tb = b.updatedAt?.toMillis() ?? 0;
    if (tb !== ta) return tb - ta;
    return (b.date ?? '').localeCompare(a.date ?? '');
  });
}

/**
 * Updates category or metadata on an existing original game record.
 */
export async function updateOriginalGameMeta(
  gameKey: string,
  patch: Partial<
    Pick<
      OriginalGameDoc,
      'category' | 'blackName' | 'whiteName' | 'result' | 'event' | 'date' | 'notes'
    >
  >,
  actorUid: string
): Promise<void> {
  const firestore = requireDb();
  const payload: Record<string, unknown> = {
    updatedBy: actorUid,
    updatedAt: serverTimestamp(),
  };
  if (patch.category !== undefined) payload.category = patch.category;
  if (patch.blackName !== undefined) payload.blackName = patch.blackName.trim();
  if (patch.whiteName !== undefined) payload.whiteName = patch.whiteName.trim();
  if (patch.result !== undefined) payload.result = patch.result.trim();
  if (patch.event !== undefined) payload.event = patch.event.trim();
  if (patch.date !== undefined) payload.date = patch.date.trim();
  if (patch.notes !== undefined) payload.notes = patch.notes.trim();

  await updateDoc(doc(firestore, 'originalGames', gameKey), payload);
  const cached = memoryCache.get(gameKey);
  if (cached) {
    memoryCache.set(gameKey, { ...cached, ...patch, updatedBy: actorUid });
  }
}

export async function deleteOriginalGame(gameKey: string): Promise<void> {
  const firestore = requireDb();
  await deleteDoc(doc(firestore, 'originalGames', gameKey));
  memoryCache.delete(gameKey);
}

import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  where,
  type Timestamp,
} from 'firebase/firestore';
import { db } from '../config/firebase';
import { importCandidatePack } from '../lib/candidateImport';
import { parsePuzzlePack } from '../lib/packExport';
import { exportGameToSgf } from '../lib/sgf';
import { countVariationNodes } from '../lib/variationTree';
import {
  toOriginalAnalysisId,
  toOriginalGameKey,
} from './originalGameService';
import {
  queryPoolPuzzlesBySourceGame,
  queryProblemPool,
  type PoolPuzzleDoc,
} from './poolService';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type { GameDoc } from '../types/phase3';

export type KeyMomentKind = 'mistake' | 'brilliant';

export interface GameKeyMoment {
  moveNumber: number;
  kind: KeyMomentKind;
  puzzle: AuthorDraftPuzzle;
  /** Populated once the teacher saves this key moment into Problem Pool / Class Workbook. */
  savedPoolId?: string | null;
}

export type AnalysisJobStatus = 'idle' | 'running' | 'ready' | 'error';

export interface GameAnalysisDoc {
  gameId: string;
  classId: string;
  moments: GameKeyMoment[];
  /** Per-move Black winrate (0..100) from Pass 1 scan (index = move number 0..N). Teacher/Dojo only! */
  blackWinrates?: number[];
  /** Per-move Black score lead from Pass 1 scan (index = move number 0..N). Teacher/Dojo only! */
  blackScoreLeads?: number[];
  /** Move numbers hidden by the teacher for this game's replay ONLY (never deletes or modifies problemPool). */
  hiddenMoveNumbers?: number[];
  /** Status of Cloud Run 1-click auto-analysis job (Phase 2). */
  status?: AnalysisJobStatus;
  errorMessage?: string | null;
  updatedBy: string;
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

function sanitizeFileSegment(raw: string): string {
  return raw
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 32);
}

/**
 * Generates a clean, Colab-friendly SGF filename with embedded `__<gameId>`
 * so batch analysis JSON results match back to the exact student game automatically.
 */
export function formatStudentSgfExportName(game: GameDoc): string {
  const dateObj =
    game.finishedAt?.toDate() ??
    game.updatedAt?.toDate() ??
    game.createdAt?.toDate() ??
    new Date();
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  const b = sanitizeFileSegment(game.blackName || 'Black');
  const w = sanitizeFileSegment(game.whiteName || 'White');
  return `${y}-${m}-${d}_${b}_vs_${w}__${game.id}.sgf`;
}

export function getExportableGameSgf(game: GameDoc): string {
  if (game.sgf && game.sgf.trim().startsWith('(')) {
    return game.sgf;
  }
  return exportGameToSgf({
    ...game,
    result: game.result === 'Pending' ? '?' : game.result,
  });
}

/**
 * Extracts the embedded Firestore gameId from filenames like `2026-12-27_B_vs_W__<gameId>.sgf`.
 */
export function extractGameIdFromSourceName(rawName: string): string | null {
  const base = rawName.replace(/^.*[/\\]/, '').trim();
  const stem = base.toLowerCase().endsWith('.sgf') ? base.slice(0, -4) : base;
  const idx = stem.lastIndexOf('__');
  if (idx < 0) return null;
  const id = stem.slice(idx + 2).trim();
  return id.length >= 6 ? id : null;
}

/**
 * Classifies a candidate key moment as either 'brilliant' (妙手) or 'mistake' (问题手).
 */
export function classifyMomentKind(puzzle: AuthorDraftPuzzle): KeyMomentKind {
  if (puzzle.aiHighlight?.includes('妙手')) return 'brilliant';
  return 'mistake';
}

/**
 * Parses Colab / Academy JSON bundles (candidates_*.json, *_solved.json, puzzles_ready.json, or array).
 */
export function parseKeyMomentsBundle(rawText: string): AuthorDraftPuzzle[] {
  const clean = rawText.replace(/^\uFEFF/, '');
  try {
    return parsePuzzlePack(clean).puzzles;
  } catch {
    // Fall through
  }
  const parsed: unknown = JSON.parse(clean);
  try {
    return importCandidatePack(parsed).puzzles;
  } catch {
    // Fall through
  }
  if (Array.isArray(parsed)) {
    return parsed as AuthorDraftPuzzle[];
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as { puzzles?: unknown }).puzzles)
  ) {
    return (parsed as { puzzles: AuthorDraftPuzzle[] }).puzzles;
  }
  throw new Error(
    'Unsupported JSON format. Please upload candidates.json, *_solved.json, or puzzles_ready.json.'
  );
}

export function mergeGameKeyMoments(
  existing: readonly GameKeyMoment[],
  incoming: readonly GameKeyMoment[]
): GameKeyMoment[] {
  const byMove = new Map<number, GameKeyMoment>();
  for (const m of existing) byMove.set(m.moveNumber, m);
  for (const next of incoming) {
    const prev = byMove.get(next.moveNumber);
    if (!prev) {
      byMove.set(next.moveNumber, next);
      continue;
    }
    const prevNodes = prev.puzzle.moves ? countVariationNodes(prev.puzzle.moves) : 0;
    const nextNodes = next.puzzle.moves ? countVariationNodes(next.puzzle.moves) : 0;
    if (nextNodes >= prevNodes) {
      byMove.set(next.moveNumber, {
        ...next,
        savedPoolId: prev.savedPoolId ?? next.savedPoolId ?? null,
      });
    }
  }
  return Array.from(byMove.values()).sort((a, b) => a.moveNumber - b.moveNumber);
}

function parseHiddenMoves(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw.filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1)
    )
  ).sort((a, b) => a - b);
}

function parseStatus(raw: unknown): AnalysisJobStatus | undefined {
  if (raw === 'idle' || raw === 'running' || raw === 'ready' || raw === 'error') {
    return raw;
  }
  return undefined;
}

function parseNumericArray(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out = raw.filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v)
  );
  return out.length > 0 ? out : undefined;
}

export async function getGameAnalysis(
  gameId: string
): Promise<GameAnalysisDoc | null> {
  if (!gameId) return null;
  const snap = await getDoc(doc(requireDb(), 'gameAnalyses', gameId));
  if (!snap.exists()) return null;
  const data = snap.data();
  const moments = Array.isArray(data.moments)
    ? (data.moments as GameKeyMoment[]).sort((a, b) => a.moveNumber - b.moveNumber)
    : [];
  return {
    gameId: snap.id,
    classId: typeof data.classId === 'string' ? data.classId : '',
    moments,
    blackWinrates: parseNumericArray(data.blackWinrates),
    blackScoreLeads: parseNumericArray(data.blackScoreLeads),
    hiddenMoveNumbers: parseHiddenMoves(data.hiddenMoveNumbers),
    status: parseStatus(data.status),
    errorMessage: typeof data.errorMessage === 'string' ? data.errorMessage : null,
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : '',
    updatedAt: (data.updatedAt as Timestamp | null) ?? null,
  };
}

export async function saveGameAnalysis(input: {
  gameId: string;
  classId: string;
  moments: readonly GameKeyMoment[];
  hiddenMoveNumbers?: readonly number[];
  status?: AnalysisJobStatus;
  errorMessage?: string | null;
  actorUid: string;
}): Promise<void> {
  const sorted = [...input.moments].sort((a, b) => a.moveNumber - b.moveNumber);
  const payload: Record<string, unknown> = {
    gameId: input.gameId,
    classId: input.classId,
    moments: stripUndefined(sorted),
    updatedBy: input.actorUid,
    updatedAt: serverTimestamp(),
  };
  if (input.hiddenMoveNumbers !== undefined) {
    payload.hiddenMoveNumbers = parseHiddenMoves(input.hiddenMoveNumbers);
  }
  if (input.status !== undefined) payload.status = input.status;
  if (input.errorMessage !== undefined) payload.errorMessage = input.errorMessage;
  await setDoc(doc(requireDb(), 'gameAnalyses', input.gameId), payload, {
    merge: true,
  });
}

/**
 * Hides a single move from this game's replay ONLY (never touches problemPool).
 */
export async function hideReplayKeyMoment(input: {
  gameId: string;
  classId: string;
  moments: readonly GameKeyMoment[];
  hiddenMoveNumbers?: readonly number[];
  moveNumber: number;
  actorUid: string;
}): Promise<number[]> {
  const nextHidden = parseHiddenMoves([
    ...(input.hiddenMoveNumbers ?? []),
    input.moveNumber,
  ]);
  await saveGameAnalysis({
    gameId: input.gameId,
    classId: input.classId,
    moments: input.moments,
    hiddenMoveNumbers: nextHidden,
    actorUid: input.actorUid,
  });
  return nextHidden;
}

/**
 * Restores all hidden moves for this game's replay.
 */
export async function restoreHiddenReplayMoments(input: {
  gameId: string;
  classId: string;
  moments: readonly GameKeyMoment[];
  actorUid: string;
}): Promise<void> {
  await saveGameAnalysis({
    gameId: input.gameId,
    classId: input.classId,
    moments: input.moments,
    hiddenMoveNumbers: [],
    actorUid: input.actorUid,
  });
}

export function isCloudAutoAnalysisConfigured(): boolean {
  const url = import.meta.env.VITE_ANALYSIS_API_URL as string | undefined;
  return Boolean(url && url.trim().startsWith('http'));
}

/**
 * Phase-2 Cloud Run GPU 1-click auto-analysis hook (requires VITE_ANALYSIS_API_URL).
 * Sends ONLY raw SGF moves (no student PII) + Firebase ID token for teacher/admin verification.
 */
export async function requestCloudAutoAnalysis(input: {
  analysisId: string;
  classId: string;
  sgf: string;
  category: 'student' | 'pro' | 'teacher';
  maxMoments?: number;
  idToken: string;
}): Promise<{ ok: boolean; momentsCount?: number; message?: string }> {
  const endpoint = (import.meta.env.VITE_ANALYSIS_API_URL as string | undefined)?.trim();
  if (!endpoint) {
    return {
      ok: false,
      message: 'CLOUD_NOT_CONFIGURED',
    };
  }
  const url = `${endpoint.replace(/\/+$/, '')}/analyze`;
  const bodyStr = JSON.stringify({
    analysisId: input.analysisId,
    classId: input.classId,
    sgf: input.sgf,
    category: input.category,
    maxMoments: input.maxMoments ?? 5,
  });

  const maxAttempts = 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timeoutId = globalThis.setTimeout(() => controller.abort(), 240_000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${input.idToken}`,
        },
        body: bodyStr,
        signal: controller.signal,
      });

      // Retry once on transient Cloud Run scaling / busy gateway responses
      if (
        attempt < maxAttempts &&
        (res.status === 429 ||
          res.status === 502 ||
          res.status === 503 ||
          res.status === 504)
      ) {
        globalThis.clearTimeout(timeoutId);
        await new Promise((r) => globalThis.setTimeout(r, 4000));
        continue;
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        let parsedDetail = '';
        if (errText) {
          try {
            const obj = JSON.parse(errText) as {
              detail?: unknown;
              message?: unknown;
            };
            if (typeof obj.detail === 'string') parsedDetail = obj.detail;
            else if (typeof obj.message === 'string') parsedDetail = obj.message;
          } catch {
            parsedDetail = errText.slice(0, 300);
          }
        }
        throw new Error(
          parsedDetail || `Analysis request failed (HTTP ${res.status})`
        );
      }
      const json = (await res.json()) as { momentsCount?: number };
      return { ok: true, momentsCount: json.momentsCount };
    } catch (err) {
      globalThis.clearTimeout(timeoutId);
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error(
          'Cloud GPU analysis timed out (>4 min). Please retry or check Cloud Run logs.'
        );
      }
      // Retry once on transient network / CORS-masked 503 ("Failed to fetch")
      if (attempt < maxAttempts && err instanceof TypeError) {
        await new Promise((r) => globalThis.setTimeout(r, 4000));
        continue;
      }
      if (err instanceof TypeError) {
        throw new Error(
          'Cloud GPU is temporarily busy or unreachable (network error). Please retry in a few seconds.'
        );
      }
      throw err;
    } finally {
      globalThis.clearTimeout(timeoutId);
    }
  }
  throw new Error('Analysis request failed after retry.');
}

export async function updateGameMomentMeta(input: {
  gameId: string;
  classId: string;
  moments: readonly GameKeyMoment[];
  moveNumber: number;
  patch: Partial<Pick<GameKeyMoment, 'kind' | 'savedPoolId'>>;
  actorUid: string;
}): Promise<GameKeyMoment[]> {
  const next = input.moments.map((m) =>
    m.moveNumber === input.moveNumber ? { ...m, ...input.patch } : m
  );
  await saveGameAnalysis({
    gameId: input.gameId,
    classId: input.classId,
    moments: next,
    actorUid: input.actorUid,
  });
  return next;
}

/**
 * Spark-safe on-demand list of all game analyses (teachers & admins only).
 */
export async function listAllGameAnalyses(): Promise<Map<string, GameAnalysisDoc>> {
  const snap = await getDocs(collection(requireDb(), 'gameAnalyses'));
  const map = new Map<string, GameAnalysisDoc>();
  for (const d of snap.docs) {
    const data = d.data();
    const moments = Array.isArray(data.moments)
      ? (data.moments as GameKeyMoment[]).sort((a, b) => a.moveNumber - b.moveNumber)
      : [];
    map.set(d.id, {
      gameId: d.id,
      classId: typeof data.classId === 'string' ? data.classId : '',
      moments,
      blackWinrates: parseNumericArray(data.blackWinrates),
      blackScoreLeads: parseNumericArray(data.blackScoreLeads),
      hiddenMoveNumbers: parseHiddenMoves(data.hiddenMoveNumbers),
      status: parseStatus(data.status),
      errorMessage: typeof data.errorMessage === 'string' ? data.errorMessage : null,
      updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : '',
      updatedAt: (data.updatedAt as Timestamp | null) ?? null,
    });
  }
  return map;
}

/**
 * Pure helper: automatically merges approved `problemPool` puzzles (created in Author Mode)
 * into the `analyses` map keyed by student `gameId` AND original library `orig_<gameKey>`.
 * Teachers NEVER have to re-import a JSON if they already reviewed puzzles in Author Mode!
 */
export function linkPoolPuzzlesToAnalyses(
  poolPuzzles: readonly PoolPuzzleDoc[],
  baseAnalyses: Map<string, GameAnalysisDoc>
): Map<string, GameAnalysisDoc> {
  const merged = new Map<string, GameAnalysisDoc>(baseAnalyses);
  const byKey = new Map<string, GameKeyMoment[]>();

  for (const p of poolPuzzles) {
    if (!p.sourceGame || typeof p.moveNumber !== 'number' || p.moveNumber < 1) {
      continue;
    }
    const moment: GameKeyMoment = {
      moveNumber: p.moveNumber,
      kind: classifyMomentKind(p),
      puzzle: p,
      savedPoolId: p.id,
    };

    const keys = new Set<string>();
    const embeddedId = extractGameIdFromSourceName(p.sourceGame);
    if (embeddedId) keys.add(embeddedId);
    keys.add(toOriginalAnalysisId(toOriginalGameKey(p.sourceGame)));

    for (const k of keys) {
      const arr = byKey.get(k) ?? [];
      arr.push(moment);
      byKey.set(k, arr);
    }
  }

  // First, filter hiddenMoveNumbers out of existing baseAnalyses entries
  for (const [id, docItem] of merged.entries()) {
    const hiddenSet = new Set(docItem.hiddenMoveNumbers ?? []);
    if (hiddenSet.size > 0) {
      merged.set(id, {
        ...docItem,
        moments: docItem.moments.filter((m) => !hiddenSet.has(m.moveNumber)),
      });
    }
  }

  for (const [analysisId, poolMoments] of byKey.entries()) {
    const existing = merged.get(analysisId);
    const hidden = existing?.hiddenMoveNumbers ?? [];
    const hiddenSet = new Set(hidden);
    const combined = mergeGameKeyMoments(
      existing?.moments ?? [],
      poolMoments
    ).filter((m) => !hiddenSet.has(m.moveNumber));
    merged.set(analysisId, {
      gameId: analysisId,
      classId: existing?.classId ?? '',
      moments: combined,
      blackWinrates: existing?.blackWinrates,
      blackScoreLeads: existing?.blackScoreLeads,
      hiddenMoveNumbers: hidden,
      status: existing?.status,
      errorMessage: existing?.errorMessage ?? null,
      updatedBy: existing?.updatedBy ?? '',
      updatedAt: existing?.updatedAt ?? null,
    });
  }

  return merged;
}

/**
 * Loads all explicit `gameAnalyses` AND automatically merges all Author-approved
 * `problemPool` puzzles that share a `sourceGame` + `moveNumber` (zero duplicate imports!).
 */
export async function listMergedGameAnalyses(): Promise<{
  analyses: Map<string, GameAnalysisDoc>;
  poolPuzzles: PoolPuzzleDoc[];
}> {
  const [rawAnalyses, poolPuzzles] = await Promise.all([
    listAllGameAnalyses(),
    queryProblemPool({ maxResults: 500 }),
  ]);
  return {
    analyses: linkPoolPuzzlesToAnalyses(poolPuzzles, rawAnalyses),
    poolPuzzles,
  };
}

/**
 * Loads key moments for a single game (explicit `gameAnalyses` + auto-linked Author `problemPool` puzzles).
 */
export async function getMergedGameAnalysis(
  analysisId: string,
  sourceFileName?: string | null
): Promise<GameKeyMoment[]> {
  const [explicitDoc, poolByName] = await Promise.all([
    analysisId ? getGameAnalysis(analysisId) : Promise.resolve(null),
    sourceFileName
      ? queryPoolPuzzlesBySourceGame(sourceFileName)
      : Promise.resolve<PoolPuzzleDoc[]>([]),
  ]);

  let poolMoments: GameKeyMoment[] = poolByName
    .filter((p) => typeof p.moveNumber === 'number' && p.moveNumber >= 1)
    .map((p) => ({
      moveNumber: p.moveNumber!,
      kind: classifyMomentKind(p),
      puzzle: p,
      savedPoolId: p.id,
    }));

  // Fallback when sourceFileName had different casing / path formatting in older pool docs
  if (poolMoments.length === 0 && analysisId.startsWith('orig_')) {
    const targetKey = analysisId.slice('orig_'.length);
    const allPool = await queryProblemPool({ maxResults: 500 });
    poolMoments = allPool
      .filter(
        (p) =>
          Boolean(p.sourceGame) &&
          typeof p.moveNumber === 'number' &&
          p.moveNumber >= 1 &&
          toOriginalGameKey(p.sourceGame!) === targetKey
      )
      .map((p) => ({
        moveNumber: p.moveNumber!,
        kind: classifyMomentKind(p),
        puzzle: p,
        savedPoolId: p.id,
      }));
  }

  const hiddenSet = new Set(explicitDoc?.hiddenMoveNumbers ?? []);
  return mergeGameKeyMoments(explicitDoc?.moments ?? [], poolMoments).filter(
    (m) => !hiddenSet.has(m.moveNumber)
  );
}

/**
 * Spark-safe on-demand list of saved student games across specified classes (or all classes for admin).
 */
export async function listSavedStudentGames(
  classIds?: readonly string[]
): Promise<GameDoc[]> {
  const firestore = requireDb();
  const gamesCol = collection(firestore, 'games');
  let docs: GameDoc[] = [];

  if (!classIds) {
    const snap = await getDocs(gamesCol);
    docs = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as GameDoc);
  } else {
    if (classIds.length === 0) return [];
    // Firestore 'in' queries accept up to 30 values per batch
    for (let i = 0; i < classIds.length; i += 30) {
      const chunk = classIds.slice(i, i + 30);
      const snap = await getDocs(query(gamesCol, where('classId', 'in', chunk)));
      for (const d of snap.docs) {
        docs.push({ ...d.data(), id: d.id } as GameDoc);
      }
    }
  }

  // Keep finished games or games with moves played (exclude empty open/scheduled/cancelled)
  const saved = docs.filter(
    (g) =>
      g.status !== 'cancelled' &&
      (g.status === 'finished' || g.moves.length > 0 || Boolean(g.sgf))
  );
  saved.sort((a, b) => {
    const aMs = (a.finishedAt ?? a.updatedAt ?? a.createdAt)?.toMillis() ?? 0;
    const bMs = (b.finishedAt ?? b.updatedAt ?? b.createdAt)?.toMillis() ?? 0;
    return bMs - aMs || a.id.localeCompare(b.id);
  });
  return saved;
}

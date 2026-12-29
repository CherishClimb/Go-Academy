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
import type { AuthorDraftPuzzle, StoneColor } from '../types/curriculum';
import type { GameMove } from '../lib/goEngine';
import type { GameDoc } from '../types/phase3';

export type KeyMomentKind = 'mistake' | 'brilliant';

export interface StageAccuracyStat {
  moves: number;
  avgCappedLoss: number | null;
}

export interface SideAccuracyStats {
  moves: number;
  top1Pct: number;
  avgCappedLoss: number;
  blunders: number;
  byStage: {
    opening: StageAccuracyStat;
    middlegame: StageAccuracyStat;
    endgame: StageAccuracyStat;
  };
}

export interface GameAccuracyStats {
  black: SideAccuracyStats;
  white: SideAccuracyStats;
}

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
  /** Opponent-aware per-side & per-stage capped score loss stats (pro/teacher games only). */
  gameStats?: GameAccuracyStats;
  /** Per-move Pass-1 Top-1 8-move PVs ("Q16,D4,R14,...") for pro/teacher games only (~6 KB). */
  moveBestPvs?: string[];
  /** Move numbers hidden by the teacher for this game's replay ONLY (never deletes or modifies problemPool). */
  hiddenMoveNumbers?: number[];
  /** Status of Cloud Run 1-click auto-analysis job (Phase 2). */
  status?: AnalysisJobStatus;
  errorMessage?: string | null;
  updatedBy: string;
  updatedAt: Timestamp | null;
}

const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

/** Decodes a compact 361-char quantized ownership string ('0'..'8') into a boardSize x boardSize grid in [-1, +1]. */
export function decodeOwnershipMap(
  encoded: string | null | undefined,
  boardSize: number
): number[][] | null {
  if (!encoded || encoded.length !== boardSize * boardSize) return null;
  const grid: number[][] = [];
  for (let y = 0; y < boardSize; y += 1) {
    const row: number[] = [];
    for (let x = 0; x < boardSize; x += 1) {
      const digit = Number(encoded[y * boardSize + x]);
      if (!Number.isFinite(digit)) return null;
      row.push((digit - 4) / 4);
    }
    grid.push(row);
  }
  return grid;
}

/** Converts a single GTP coordinate ("Q16") to zero-based {x, y}, or null for pass/invalid. */
export function parseGtpPoint(
  gtp: string,
  boardSize: number
): { x: number; y: number } | null {
  const s = (gtp || '').trim().toUpperCase();
  if (!s || s === 'PASS') return null;
  const x = GTP_COLS.indexOf(s[0]);
  if (x < 0 || x >= boardSize) return null;
  const rowNum = Number(s.slice(1));
  if (!Number.isInteger(rowNum)) return null;
  const y = boardSize - rowNum;
  if (y < 0 || y >= boardSize) return null;
  return { x, y };
}

/** Converts a comma-separated GTP PV ("Q16,D4,R14") or string[] into alternating GameMove[]. */
export function parsePvToGameMoves(
  pvInput: string | readonly string[] | undefined,
  startColor: StoneColor,
  boardSize: number
): GameMove[] {
  if (!pvInput) return [];
  const tokens =
    typeof pvInput === 'string'
      ? pvInput.split(',').map((s) => s.trim()).filter(Boolean)
      : pvInput;
  const moves: GameMove[] = [];
  let color: StoneColor = startColor;
  for (const tok of tokens) {
    const pt = parseGtpPoint(tok, boardSize);
    if (!pt) {
      moves.push({ type: 'pass', color });
    } else {
      moves.push({ type: 'play', color, x: pt.x, y: pt.y });
    }
    color = color === 'B' ? 'W' : 'B';
  }
  return moves;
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
        puzzle: {
          ...next.puzzle,
          // Preserve analysis-only fields stripped from lean problemPool copies
          ownershipMap: next.puzzle.ownershipMap ?? prev.puzzle.ownershipMap,
          mistakeType: next.puzzle.mistakeType ?? prev.puzzle.mistakeType,
          rightMoves:
            next.puzzle.rightMoves && next.puzzle.rightMoves.length > 0
              ? next.puzzle.rightMoves
              : prev.puzzle.rightMoves,
          wrongMoves:
            next.puzzle.wrongMoves && next.puzzle.wrongMoves.length > 0
              ? next.puzzle.wrongMoves
              : prev.puzzle.wrongMoves,
        },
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

function parseGameStats(raw: unknown): GameAccuracyStats | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (!obj.black || !obj.white || typeof obj.black !== 'object' || typeof obj.white !== 'object') {
    return undefined;
  }
  return obj as unknown as GameAccuracyStats;
}

function parseStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.map((v) => (typeof v === 'string' ? v : ''));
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
    gameStats: parseGameStats(data.gameStats),
    moveBestPvs: parseStringArray(data.moveBestPvs),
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

const inFlightCloudAnalysisIds = new Set<string>();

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
  if (inFlightCloudAnalysisIds.has(input.analysisId)) {
    throw new Error('This game is already being analyzed — please wait for it to finish.');
  }
  inFlightCloudAnalysisIds.add(input.analysisId);
  const url = `${endpoint.replace(/\/+$/, '')}/analyze`;
  const bodyStr = JSON.stringify({
    analysisId: input.analysisId,
    classId: input.classId,
    sgf: input.sgf,
    category: input.category,
    maxMoments: input.maxMoments ?? 5,
  });

  try {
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
  } finally {
    inFlightCloudAnalysisIds.delete(input.analysisId);
  }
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
      gameStats: parseGameStats(data.gameStats),
      moveBestPvs: parseStringArray(data.moveBestPvs),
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
      gameStats: existing?.gameStats,
      moveBestPvs: existing?.moveBestPvs,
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

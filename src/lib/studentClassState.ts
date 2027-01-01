import type { AuthorDraftPuzzle } from '../types/curriculum.ts';
import type {
  LessonSummaryDoc,
  LessonSummaryPuzzleSnapshot,
  LessonSummaryReviewedGame,
} from '../types/models.ts';
import type { VariationMoveNode } from '../types/puzzle.ts';
import type { GameDoc } from '../types/phase3.ts';
import { treeDepth } from './poolPayload.ts';
import { answersFromTree, resolveOutcomes } from './solvedTree.ts';

/**
 * Inside `lessonSummaries/{id}`, `puzzleSnapshots` adds 2 extra Firestore nesting levels
 * (array + map), so cap inline trees at 6 plies (12 nested levels + 4 wrapper = 16 < 20).
 */
export const MAX_SNAPSHOT_NESTED_PLIES = 6;

/** Allows ONLY http:// or https:// URLs (blocks javascript:, data:, etc. XSS vectors). */
export function sanitizeHttpUrl(raw: string | null | undefined, maxLen = 500): string {
  const trimmed = (raw ?? '').trim().slice(0, maxLen);
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : '';
}

/** Normalizes any input into a strict YYYY-MM-DD date string (falls back to today). */
export function normalizeSessionDate(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  return new Date().toISOString().slice(0, 10);
}

export type ClassTab = 'homework' | 'games' | 'footprint' | 'live' | 'admin';

export const STUDENT_CLASS_TABS: readonly ClassTab[] = [
  'homework',
  'games',
  'footprint',
  'live',
];

export const TEACHER_CLASS_TABS: readonly ClassTab[] = [
  'live',
  'homework',
  'games',
  'footprint',
  'admin',
];

/**
 * Single source of truth for ClassPage tab resolution & legacy URL compatibility:
 * - `?tab=workbook` -> `'homework'`
 * - `?tab=fourth`   -> `'admin'` for teachers, `'footprint'` for students
 * - `?tab=admin`    -> `'admin'` for teachers; falls back to student default for students
 * - No valid param  -> teacher lands on `'live'`; student lands on `'live'` if isLive else `'homework'`
 */
export function resolveClassTab(params: {
  rawTab: string | null | undefined;
  isTeacher: boolean;
  isLive: boolean;
}): ClassTab {
  const { rawTab, isTeacher, isLive } = params;
  const normalized = (rawTab ?? '').trim().toLowerCase();

  if (normalized === 'workbook' || normalized === 'homework') {
    return 'homework';
  }
  if (normalized === 'games') {
    return 'games';
  }
  if (normalized === 'footprint') {
    return 'footprint';
  }
  if (normalized === 'live') {
    return 'live';
  }
  if (normalized === 'fourth') {
    return isTeacher ? 'admin' : 'footprint';
  }
  if (normalized === 'admin') {
    return isTeacher ? 'admin' : isLive ? 'live' : 'homework';
  }

  if (isTeacher) return 'live';
  return isLive ? 'live' : 'homework';
}

/**
 * Deterministic, Firestore-safe ID for idempotent per-session lesson summary archiving.
 * Publishing the same session twice updates the same document instead of creating duplicates;
 * a new date or different lecture creates a separate chronological archive entry.
 */
export function buildLessonSummaryId(params: {
  sessionDate: string;
  sourceLectureId?: string | null;
  sessionKey?: string | null;
}): string {
  const cleanDate = normalizeSessionDate(params.sessionDate);

  const rawKey = (params.sessionKey ?? '').trim();
  const slugify = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 64);

  if (rawKey) {
    const slug = slugify(rawKey);
    if (slug) return `session-${slug}`;
  }

  const lecSlug = params.sourceLectureId ? slugify(params.sourceLectureId) : '';
  return lecSlug ? `session-${cleanDate}-${lecSlug}` : `session-${cleanDate}`;
}

export function buildLessonSessionKey(params: {
  sessionDate: string;
  sourceLectureId?: string | null;
  disambiguator?: string | null;
}): string {
  const cleanDate = normalizeSessionDate(params.sessionDate);
  const lec = (params.sourceLectureId ?? '').trim();
  if (lec) return `${cleanDate}__${lec}`;
  const extra = (params.disambiguator ?? '').trim();
  return extra ? `${cleanDate}__${extra}` : cleanDate;
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripUndefinedDeep) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = stripUndefinedDeep(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Serializes an Academy puzzle into a self-contained snapshot inside `LessonSummaryDoc`.
 * Respects ADR-004 (trees > 8 plies serialize into `movesJson` to avoid Firestore's 20-level cap)
 * so editing or deleting the source pool puzzle never breaks student footprint history.
 */
export function serializeSummaryPuzzleSnapshot(
  puzzle: Pick<
    AuthorDraftPuzzle,
    | 'id'
    | 'title'
    | 'boardSize'
    | 'toPlay'
    | 'objective'
    | 'stones'
    | 'moves'
    | 'rightMoves'
    | 'wrongMoves'
    | 'unlistedMoves'
    | 'focusBox'
  > & { otherMoves?: readonly VariationMoveNode[] }
): LessonSummaryPuzzleSnapshot {
  const rawMoves = Array.isArray(puzzle.moves) ? puzzle.moves : undefined;
  // Resolve missing outcomes from legacy rightMoves/wrongMoves BEFORE deriving answers (ADR-012)
  const resolvedMoves =
    rawMoves && rawMoves.length > 0
      ? resolveOutcomes(rawMoves, puzzle.rightMoves, puzzle.wrongMoves)
      : undefined;
  const derived =
    resolvedMoves && resolvedMoves.length > 0
      ? answersFromTree(puzzle.boardSize, resolvedMoves)
      : {
          rightMoves: puzzle.rightMoves ?? [],
          wrongMoves: puzzle.wrongMoves ?? [],
        };

  const snap: LessonSummaryPuzzleSnapshot = {
    id: puzzle.id,
    title: puzzle.title,
    boardSize: puzzle.boardSize,
    toPlay: puzzle.toPlay,
    objective: puzzle.objective ?? '',
    stones: puzzle.stones.map((s) => ({ x: s.x, y: s.y, color: s.color })),
    rightMoves: derived.rightMoves,
    wrongMoves: derived.wrongMoves,
    ...(puzzle.unlistedMoves ? { unlistedMoves: puzzle.unlistedMoves } : {}),
    ...(puzzle.focusBox ? { focusBox: puzzle.focusBox } : {}),
  };

  if (resolvedMoves && resolvedMoves.length > 0) {
    if (treeDepth(resolvedMoves) > MAX_SNAPSHOT_NESTED_PLIES) {
      snap.movesJson = JSON.stringify(resolvedMoves);
    } else {
      snap.moves = resolvedMoves;
    }
  }
  if (Array.isArray(puzzle.otherMoves) && puzzle.otherMoves.length > 0) {
    snap.otherMovesJson = JSON.stringify(puzzle.otherMoves);
  }

  return stripUndefinedDeep(snap);
}

/**
 * Hydrates a stored `LessonSummaryPuzzleSnapshot` back into an `AuthorDraftPuzzle`
 * that can be passed directly into `fromAcademyPuzzle` / `prepareForStudents` (ADR-012).
 */
export function hydrateSummaryPuzzleSnapshot(
  snap: LessonSummaryPuzzleSnapshot
): AuthorDraftPuzzle & { otherMoves?: VariationMoveNode[] } {
  let moves: VariationMoveNode[] | undefined = Array.isArray(snap.moves)
    ? snap.moves
    : undefined;
  if (!moves && typeof snap.movesJson === 'string' && snap.movesJson.trim()) {
    try {
      const parsed = JSON.parse(snap.movesJson);
      if (Array.isArray(parsed)) moves = parsed as VariationMoveNode[];
    } catch {
      moves = undefined;
    }
  }

  let otherMoves: VariationMoveNode[] | undefined;
  if (typeof snap.otherMovesJson === 'string' && snap.otherMovesJson.trim()) {
    try {
      const parsed = JSON.parse(snap.otherMovesJson);
      if (Array.isArray(parsed) && parsed.length > 0) {
        otherMoves = parsed as VariationMoveNode[];
      }
    } catch {
      otherMoves = undefined;
    }
  }

  return {
    id: snap.id,
    title: snap.title,
    boardSize: snap.boardSize,
    toPlay: snap.toPlay,
    objective: snap.objective,
    stones: snap.stones,
    ...(moves ? { moves } : {}),
    ...(otherMoves ? { otherMoves } : {}),
    ...(snap.rightMoves ? { rightMoves: snap.rightMoves } : {}),
    ...(snap.wrongMoves ? { wrongMoves: snap.wrongMoves } : {}),
    ...(snap.unlistedMoves ? { unlistedMoves: snap.unlistedMoves } : {}),
    ...(snap.focusBox ? { focusBox: snap.focusBox } : {}),
    status: 'ready',
  };
}

/**
 * Returns the Monday 00:00:00.000 local timestamp for the week containing `nowMs`.
 */
export function getStartOfIsoWeekMs(nowMs: number): number {
  const d = new Date(nowMs);
  const day = d.getDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const diffToMonday = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diffToMonday);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export interface WeeklyPlaySummary {
  completedThisWeek: number;
  totalFinishedInClass: number;
  activeOrScheduled: GameDoc[];
}

function gameTimestampMs(
  ts: { toMillis?: () => number } | number | null | undefined
): number | null {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (ts && typeof ts === 'object' && typeof ts.toMillis === 'function') {
    return ts.toMillis();
  }
  return null;
}

/**
 * Computes a student's weekly after-school/class play progress for `📝 作业`.
 * Strictly scoped to `classId` and games where the student is Black or White.
 */
export function computeWeeklyClassPlay(params: {
  games: readonly GameDoc[];
  uid: string;
  classId: string;
  nowMs?: number;
  weekStartMs?: number;
}): WeeklyPlaySummary {
  const { games, uid, classId } = params;
  const startMs =
    params.weekStartMs ?? getStartOfIsoWeekMs(params.nowMs ?? Date.now());

  let completedThisWeek = 0;
  let totalFinishedInClass = 0;
  const activeOrScheduled: GameDoc[] = [];
  const seenIds = new Set<string>();

  for (const g of games) {
    if (!g || seenIds.has(g.id)) continue;
    seenIds.add(g.id);
    if (g.classId !== classId) continue;
    if (g.blackUid !== uid && g.whiteUid !== uid) continue;

    if (g.status === 'finished') {
      totalFinishedInClass += 1;
      const doneMs =
        gameTimestampMs(g.finishedAt) ??
        gameTimestampMs(g.updatedAt) ??
        gameTimestampMs(g.createdAt);
      if (doneMs !== null && doneMs >= startMs) {
        completedThisWeek += 1;
      }
    } else if (
      g.status === 'active' ||
      g.status === 'scoring' ||
      g.status === 'scheduled' ||
      g.status === 'open'
    ) {
      activeOrScheduled.push(g);
    }
  }

  return { completedThisWeek, totalFinishedInClass, activeOrScheduled };
}

export interface LegacyLectureItem {
  id: string;
  title: string;
  moduleName?: string;
  teacherNotes: string;
  puzzleIds: string[];
  igsHomeworkUrl?: string;
  igsHomeworkNote?: string;
}

export interface FootprintTimelineEntry {
  key: string;
  kind: 'summary' | 'legacy_lecture';
  title: string;
  sessionDate?: string;
  moduleName?: string;
  teacherNotes: string;
  igsHomeworkUrl?: string;
  igsHomeworkNote?: string;
  summary?: LessonSummaryDoc;
  legacyLecture?: LegacyLectureItem;
  puzzleCount: number;
  reviewedGames: LessonSummaryReviewedGame[];
}

/**
 * Merges permanent `lessonSummaries` with legacy `assignedLectureIds` into one chronological
 * timeline for `👣 学习足迹`, avoiding duplicates when a lecture already has an archived summary.
 */
export function buildFootprintTimeline(
  summaries: readonly LessonSummaryDoc[],
  assignedLectures: readonly LegacyLectureItem[]
): FootprintTimelineEntry[] {
  const sortedSummaries = [...summaries].sort((a, b) => {
    const dateCmp = b.sessionDate.localeCompare(a.sessionDate);
    if (dateCmp !== 0) return dateCmp;
    const aMs = gameTimestampMs(a.publishedAt) ?? gameTimestampMs(a.updatedAt) ?? 0;
    const bMs = gameTimestampMs(b.publishedAt) ?? gameTimestampMs(b.updatedAt) ?? 0;
    return bMs - aMs || a.id.localeCompare(b.id);
  });

  const archivedLectureIds = new Set<string>();
  const entries: FootprintTimelineEntry[] = [];

  for (const s of sortedSummaries) {
    if (s.sourceLectureId) archivedLectureIds.add(s.sourceLectureId);
    entries.push({
      key: `summary:${s.id}`,
      kind: 'summary',
      title: s.title,
      sessionDate: s.sessionDate,
      moduleName: s.moduleName,
      teacherNotes: s.teacherNotes,
      igsHomeworkUrl: s.igsHomeworkUrl,
      igsHomeworkNote: s.igsHomeworkNote,
      summary: s,
      puzzleCount: s.puzzleSnapshots.length,
      reviewedGames: s.reviewedGames,
    });
  }

  // Backward-compatibility: include legacy assigned lectures not yet captured in lessonSummaries
  for (let i = assignedLectures.length - 1; i >= 0; i -= 1) {
    const lec = assignedLectures[i];
    if (archivedLectureIds.has(lec.id)) continue;
    entries.push({
      key: `legacy:${lec.id}`,
      kind: 'legacy_lecture',
      title: lec.title,
      moduleName: lec.moduleName,
      teacherNotes: lec.teacherNotes,
      igsHomeworkUrl: lec.igsHomeworkUrl,
      igsHomeworkNote: lec.igsHomeworkNote,
      legacyLecture: lec,
      puzzleCount: lec.puzzleIds.length,
      reviewedGames: [],
    });
  }

  return entries;
}

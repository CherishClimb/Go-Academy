import {
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  type Timestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import { db } from '../config/firebase';
import {
  buildLessonSessionKey,
  buildLessonSummaryId,
  normalizeSessionDate,
  sanitizeHttpUrl,
  serializeSummaryPuzzleSnapshot,
} from '../lib/studentClassState';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type {
  LessonSummaryDoc,
  LessonSummaryPuzzleSnapshot,
  LessonSummaryReviewedGame,
} from '../types/models';

const MAX_SUMMARY_BYTES = 850_000;
const MAX_SUMMARY_GAMES = 20;
const MAX_SUMMARY_PUZZLES = 50;
const MAX_SINGLE_SGF_BYTES = 120_000;

function requireDb() {
  if (!db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env.local and add your Firebase keys.'
    );
  }
  return db;
}

function summariesCol(classId: string) {
  return collection(requireDb(), 'classes', classId, 'lessonSummaries');
}

function summaryRef(classId: string, summaryId: string) {
  return doc(requireDb(), 'classes', classId, 'lessonSummaries', summaryId);
}

function mapPuzzleSnapshots(raw: unknown): LessonSummaryPuzzleSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const out: LessonSummaryPuzzleSnapshot[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const o = entry as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id.trim() : '';
    const title = typeof o.title === 'string' ? o.title.trim() : '';
    const boardSize =
      typeof o.boardSize === 'number' &&
      Number.isInteger(o.boardSize) &&
      o.boardSize >= 2 &&
      o.boardSize <= 19
        ? o.boardSize
        : 19;
    if (!id) continue;
    out.push({
      id,
      title: title || id,
      boardSize,
      toPlay: o.toPlay === 'W' ? 'W' : 'B',
      objective: typeof o.objective === 'string' ? o.objective : '',
      stones: Array.isArray(o.stones)
        ? (o.stones as LessonSummaryPuzzleSnapshot['stones'])
        : [],
      ...(Array.isArray(o.moves)
        ? { moves: o.moves as LessonSummaryPuzzleSnapshot['moves'] }
        : {}),
      ...(typeof o.movesJson === 'string' && o.movesJson.trim()
        ? { movesJson: o.movesJson }
        : {}),
      ...(typeof o.otherMovesJson === 'string' && o.otherMovesJson.trim()
        ? { otherMovesJson: o.otherMovesJson }
        : {}),
      ...(Array.isArray(o.rightMoves)
        ? { rightMoves: o.rightMoves as LessonSummaryPuzzleSnapshot['rightMoves'] }
        : {}),
      ...(Array.isArray(o.wrongMoves)
        ? { wrongMoves: o.wrongMoves as LessonSummaryPuzzleSnapshot['wrongMoves'] }
        : {}),
      ...(o.unlistedMoves === 'wrong' || o.unlistedMoves === 'uncovered'
        ? { unlistedMoves: o.unlistedMoves }
        : {}),
      ...(o.focusBox && typeof o.focusBox === 'object'
        ? { focusBox: o.focusBox as LessonSummaryPuzzleSnapshot['focusBox'] }
        : {}),
    });
  }
  return out;
}

function mapReviewedGames(raw: unknown): LessonSummaryReviewedGame[] {
  if (!Array.isArray(raw)) return [];
  const out: LessonSummaryReviewedGame[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const o = entry as Record<string, unknown>;
    const gameId = typeof o.gameId === 'string' ? o.gameId.trim() : '';
    const title = typeof o.title === 'string' ? o.title.trim() : '';
    if (!gameId || !title) continue;
    out.push({
      gameId,
      title,
      boardSize:
        typeof o.boardSize === 'number' &&
        (o.boardSize === 9 || o.boardSize === 13 || o.boardSize === 19)
          ? o.boardSize
          : 19,
      blackName: typeof o.blackName === 'string' ? o.blackName : 'Black',
      whiteName: typeof o.whiteName === 'string' ? o.whiteName : 'White',
      ...(typeof o.result === 'string' && o.result.trim()
        ? { result: o.result.trim() }
        : {}),
      ...(typeof o.sgf === 'string' && o.sgf.trim()
        ? { sgf: o.sgf }
        : {}),
    });
  }
  return out;
}

export function mapLessonSummaryDoc(
  id: string,
  classId: string,
  raw: Record<string, unknown>
): LessonSummaryDoc {
  return {
    id,
    classId: typeof raw.classId === 'string' ? raw.classId : classId,
    sessionKey: typeof raw.sessionKey === 'string' ? raw.sessionKey : id,
    sessionDate:
      typeof raw.sessionDate === 'string' && raw.sessionDate.trim()
        ? raw.sessionDate.trim()
        : new Date().toISOString().slice(0, 10),
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : 'Class Summary',
    teacherNotes: typeof raw.teacherNotes === 'string' ? raw.teacherNotes : '',
    sourceLectureId:
      typeof raw.sourceLectureId === 'string' && raw.sourceLectureId.trim()
        ? raw.sourceLectureId.trim()
        : null,
    ...(typeof raw.moduleName === 'string' && raw.moduleName.trim()
      ? { moduleName: raw.moduleName.trim() }
      : {}),
    ...(typeof raw.igsHomeworkUrl === 'string' && raw.igsHomeworkUrl.trim()
      ? { igsHomeworkUrl: raw.igsHomeworkUrl.trim() }
      : {}),
    ...(typeof raw.igsHomeworkNote === 'string' && raw.igsHomeworkNote.trim()
      ? { igsHomeworkNote: raw.igsHomeworkNote.trim() }
      : {}),
    puzzleSnapshots: mapPuzzleSnapshots(raw.puzzleSnapshots),
    reviewedGames: mapReviewedGames(raw.reviewedGames),
    publishedBy: typeof raw.publishedBy === 'string' ? raw.publishedBy : '',
    publishedAt: (raw.publishedAt as Timestamp | null) ?? null,
    updatedAt: (raw.updatedAt as Timestamp | null) ?? null,
  };
}

export function subscribeToLessonSummaries(
  classId: string,
  onData: (summaries: LessonSummaryDoc[]) => void,
  onError: (err: Error) => void,
  maxDocs = 80
): Unsubscribe {
  const q = query(
    summariesCol(classId),
    orderBy('publishedAt', 'desc'),
    limit(maxDocs)
  );
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) =>
        mapLessonSummaryDoc(d.id, classId, d.data() as Record<string, unknown>)
      );
      onData(list);
    },
    (err) => onError(err)
  );
}

export interface PublishLessonSummaryInput {
  classId: string;
  actorUid: string;
  sessionDate?: string;
  sessionKey?: string;
  title: string;
  teacherNotes: string;
  sourceLectureId?: string | null;
  moduleName?: string;
  igsHomeworkUrl?: string;
  igsHomeworkNote?: string;
  puzzles?: readonly AuthorDraftPuzzle[];
  reviewedGames?: readonly LessonSummaryReviewedGame[];
}

/**
 * Idempotently publishes or updates a self-contained Lesson Summary under
 * `classes/{classId}/lessonSummaries/{summaryId}`.
 *
 * - Re-publishing the same session updates the exact same document (preserving `publishedAt`).
 * - Embeds self-contained puzzle & game snapshots so modifying or deleting the source lecture
 *   template or pool puzzles never breaks students' historical Learning Footprint.
 */
export async function publishLessonSummary(
  input: PublishLessonSummaryInput
): Promise<string> {
  const cleanTitle = input.title.trim().slice(0, 200);
  if (!cleanTitle) {
    throw new Error('Summary title is required.');
  }
  const sessionDate = normalizeSessionDate(input.sessionDate);
  const disambiguator = !input.sourceLectureId
    ? cleanTitle
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40)
    : undefined;
  const sessionKey = (
    input.sessionKey?.trim() ||
    buildLessonSessionKey({
      sessionDate,
      sourceLectureId: input.sourceLectureId,
      disambiguator,
    })
  ).slice(0, 120);
  const summaryId = buildLessonSummaryId({
    sessionDate,
    sourceLectureId: input.sourceLectureId,
    sessionKey: input.sessionKey || sessionKey,
  });

  const puzzleSnapshots = (input.puzzles ?? [])
    .slice(0, MAX_SUMMARY_PUZZLES)
    .map((p) => serializeSummaryPuzzleSnapshot(p));

  let reviewedGames: LessonSummaryReviewedGame[] = (input.reviewedGames ?? [])
    .slice(0, MAX_SUMMARY_GAMES)
    .map((g) => ({
      gameId: g.gameId.trim(),
      title: g.title.trim().slice(0, 160),
      boardSize: g.boardSize,
      blackName: g.blackName.trim() || 'Black',
      whiteName: g.whiteName.trim() || 'White',
      ...(g.result?.trim() ? { result: g.result.trim() } : {}),
      ...(g.sgf && g.sgf.length <= MAX_SINGLE_SGF_BYTES ? { sgf: g.sgf } : {}),
    }))
    .filter((g) => g.gameId.length > 0 && g.title.length > 0);

  const safeIgsUrl = sanitizeHttpUrl(input.igsHomeworkUrl);
  const buildPayload = (games: LessonSummaryReviewedGame[]) => ({
    id: summaryId,
    classId: input.classId,
    sessionKey,
    sessionDate,
    title: cleanTitle,
    teacherNotes: input.teacherNotes.trim().slice(0, 10_000),
    sourceLectureId: input.sourceLectureId?.trim() || null,
    ...(input.moduleName?.trim() ? { moduleName: input.moduleName.trim().slice(0, 120) } : {}),
    ...(safeIgsUrl ? { igsHomeworkUrl: safeIgsUrl } : {}),
    ...(input.igsHomeworkNote?.trim()
      ? { igsHomeworkNote: input.igsHomeworkNote.trim().slice(0, 500) }
      : {}),
    puzzleSnapshots,
    reviewedGames: games,
    publishedBy: input.actorUid,
  });

  const utf8Bytes = (obj: unknown) =>
    new TextEncoder().encode(JSON.stringify(obj)).length;

  let payload = buildPayload(reviewedGames);
  if (utf8Bytes(payload) > MAX_SUMMARY_BYTES) {
    // Drop embedded SGF bodies first if payload nears Firestore's 1 MiB ceiling
    reviewedGames = reviewedGames.map(({ sgf: _drop, ...rest }) => rest);
    payload = buildPayload(reviewedGames);
  }
  if (utf8Bytes(payload) > MAX_SUMMARY_BYTES) {
    throw new Error('Lesson summary exceeds maximum size; split into fewer puzzles.');
  }

  const ref = summaryRef(input.classId, summaryId);
  await runTransaction(requireDb(), async (tx) => {
    const existing = await tx.get(ref);
    const preservedPublishedAt = existing.exists()
      ? existing.data().publishedAt ?? serverTimestamp()
      : serverTimestamp();
    tx.set(ref, {
      ...payload,
      publishedAt: preservedPublishedAt,
      updatedAt: serverTimestamp(),
    });
  });

  return summaryId;
}

export async function deleteLessonSummary(
  classId: string,
  summaryId: string
): Promise<void> {
  await deleteDoc(summaryRef(classId, summaryId));
}

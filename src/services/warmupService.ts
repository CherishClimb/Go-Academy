import {
  collection,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Timestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import { db } from '../config/firebase';
import { isSolvable, prepareForStudents } from '../lib/warmupAdapter';
import type {
  WarmupDurationSec,
  WarmupMode,
  WarmupMoveDepth,
  WarmupPuzzle,
  WarmupResultEntry,
  WarmupSessionKind,
} from '../lib/warmupAdapter';

export type WarmupSourceType = 'lecture' | 'pool' | 'upload' | 'term';

export interface ActiveWarmupDoc {
  sessionId: string;
  sessionKind: WarmupSessionKind;
  title: string;
  mode: WarmupMode;
  durationSec: WarmupDurationSec;
  /** Max student right moves per puzzle (0 = full tree/PV; 1..5 = capped moves). */
  maxPlayerMoves: WarmupMoveDepth;
  sourceType: WarmupSourceType;
  sourceLabel: string;
  puzzleIds: string[];
  inlinePuzzles: WarmupPuzzle[];
  active: boolean;
  /** True once teacher has clicked "Confirm Awards & Save to Progression" for this sessionId. */
  awardsSaved?: boolean;
  createdBy: string;
  startedAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface WarmupResultDoc extends WarmupResultEntry {
  sessionId: string;
  finishedAt: Timestamp | null;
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

const VALID_DURATIONS: readonly WarmupDurationSec[] = [
  60, 180, 300, 600, 900, 1200,
];
const VALID_DEPTHS: readonly WarmupMoveDepth[] = [0, 1, 2, 3, 4, 5];

function mapWarmupDoc(data: Record<string, unknown>): ActiveWarmupDoc {
  const rawDur = Number(data.durationSec);
  const durationSec: WarmupDurationSec = VALID_DURATIONS.includes(
    rawDur as WarmupDurationSec
  )
    ? (rawDur as WarmupDurationSec)
    : 180;
  const rawDepth = Number(data.maxPlayerMoves);
  const maxPlayerMoves: WarmupMoveDepth = VALID_DEPTHS.includes(
    rawDepth as WarmupMoveDepth
  )
    ? (rawDepth as WarmupMoveDepth)
    : 0;

  return {
    sessionId: typeof data.sessionId === 'string' ? data.sessionId : 'default',
    sessionKind: data.sessionKind === 'challenge' ? 'challenge' : 'recap',
    title: typeof data.title === 'string' ? data.title : 'Class Recap',
    mode: data.mode === 'set' ? 'set' : 'rush',
    durationSec,
    maxPlayerMoves,
    sourceType:
      data.sourceType === 'lecture' ||
      data.sourceType === 'pool' ||
      data.sourceType === 'upload' ||
      data.sourceType === 'term'
        ? data.sourceType
        : 'pool',
    sourceLabel: typeof data.sourceLabel === 'string' ? data.sourceLabel : '',
    puzzleIds: Array.isArray(data.puzzleIds)
      ? data.puzzleIds.filter((v): v is string => typeof v === 'string')
      : [],
    inlinePuzzles: Array.isArray(data.inlinePuzzles)
      ? (data.inlinePuzzles as WarmupPuzzle[]).map(prepareForStudents).filter(isSolvable)
      : [],
    active: Boolean(data.active),
    awardsSaved: Boolean(data.awardsSaved),
    createdBy: typeof data.createdBy === 'string' ? data.createdBy : '',
    startedAt: (data.startedAt as Timestamp | null) ?? null,
    updatedAt: (data.updatedAt as Timestamp | null) ?? null,
  };
}

function mapResultDoc(
  uid: string,
  data: Record<string, unknown>
): WarmupResultDoc {
  return {
    sessionId: typeof data.sessionId === 'string' ? data.sessionId : '',
    studentUid: uid,
    displayName:
      typeof data.displayName === 'string' ? data.displayName : 'Student',
    solvedCount: Number(data.solvedCount) || 0,
    attemptedCount: Number(data.attemptedCount) || 0,
    cleanFirstTryCount: Number(data.cleanFirstTryCount) || 0,
    accuracyPct: Number(data.accuracyPct) || 0,
    streakBest: Number(data.streakBest) || 0,
    elapsedSec: Number(data.elapsedSec) || 0,
    totalPuzzles: Number(data.totalPuzzles) || 0,
    missedPuzzleIds: Array.isArray(data.missedPuzzleIds)
      ? data.missedPuzzleIds.filter((v): v is string => typeof v === 'string')
      : [],
    finishedAt: (data.finishedAt as Timestamp | null) ?? null,
  };
}

export function subscribeToActiveWarmup(
  classId: string,
  onData: (warmup: ActiveWarmupDoc | null) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const firestore = requireDb();
  return onSnapshot(
    doc(firestore, 'classes', classId, 'warmups', 'active'),
    (snap) => {
      if (!snap.exists()) {
        onData(null);
        return;
      }
      onData(mapWarmupDoc(snap.data() as Record<string, unknown>));
    },
    (err) => onError(err)
  );
}

export function subscribeToWarmupResults(
  classId: string,
  sessionId: string,
  onData: (results: WarmupResultDoc[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const firestore = requireDb();
  return onSnapshot(
    collection(firestore, 'classes', classId, 'warmups', 'active', 'results'),
    (snap) => {
      const list = snap.docs
        .map((d) => mapResultDoc(d.id, d.data() as Record<string, unknown>))
        .filter((r) => r.sessionId === sessionId);
      onData(list);
    },
    (err) => onError(err)
  );
}

export async function startClassWarmup(params: {
  classId: string;
  actorUid: string;
  sessionKind?: WarmupSessionKind;
  title: string;
  mode: WarmupMode;
  durationSec: WarmupDurationSec;
  /** Max student right moves per puzzle (0 = full tree/PV; 1..5 = capped moves). */
  maxPlayerMoves: WarmupMoveDepth;
  sourceType: WarmupSourceType;
  sourceLabel: string;
  puzzleIds?: string[];
  inlinePuzzles?: WarmupPuzzle[];
}): Promise<string> {
  const firestore = requireDb();
  const puzzleIds = params.puzzleIds ?? [];
  const inlinePuzzles = params.inlinePuzzles ?? [];

  if (puzzleIds.length === 0 && inlinePuzzles.length === 0) {
    throw new Error('Select or upload at least 1 puzzle to start.');
  }
  if (inlinePuzzles.length > 50) {
    throw new Error('Uploaded sets are capped at 50 puzzles per session.');
  }

  const sessionKind: WarmupSessionKind = params.sessionKind ?? 'recap';
  const sessionId = `${sessionKind === 'challenge' ? 'tc' : 'w'}-${Date.now()}`;
  const ref = doc(firestore, 'classes', params.classId, 'warmups', 'active');

  await setDoc(ref, {
    sessionId,
    sessionKind,
    title:
      params.title.trim() ||
      (sessionKind === 'challenge' ? 'Term Grand Challenge' : 'Class Recap'),
    mode: params.mode,
    durationSec: params.durationSec,
    maxPlayerMoves: params.maxPlayerMoves,
    sourceType: params.sourceType,
    sourceLabel: params.sourceLabel.trim(),
    puzzleIds,
    inlinePuzzles: stripUndefined(inlinePuzzles),
    active: true,
    awardsSaved: false,
    createdBy: params.actorUid,
    startedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  return sessionId;
}

export async function stopClassWarmup(classId: string): Promise<void> {
  const firestore = requireDb();
  await updateDoc(doc(firestore, 'classes', classId, 'warmups', 'active'), {
    active: false,
    updatedAt: serverTimestamp(),
  });
}

export async function markWarmupAwardsSaved(classId: string): Promise<void> {
  const firestore = requireDb();
  await updateDoc(doc(firestore, 'classes', classId, 'warmups', 'active'), {
    awardsSaved: true,
    updatedAt: serverTimestamp(),
  });
}

export async function submitWarmupResult(params: {
  classId: string;
  sessionId: string;
  result: WarmupResultEntry;
}): Promise<void> {
  const firestore = requireDb();
  const ref = doc(
    firestore,
    'classes',
    params.classId,
    'warmups',
    'active',
    'results',
    params.result.studentUid
  );
  await setDoc(ref, {
    sessionId: params.sessionId,
    displayName: params.result.displayName,
    solvedCount: params.result.solvedCount,
    attemptedCount: params.result.attemptedCount,
    cleanFirstTryCount: params.result.cleanFirstTryCount,
    accuracyPct: params.result.accuracyPct,
    streakBest: params.result.streakBest,
    elapsedSec: params.result.elapsedSec,
    totalPuzzles: params.result.totalPuzzles,
    missedPuzzleIds: params.result.missedPuzzleIds,
    finishedAt: serverTimestamp(),
  });
}

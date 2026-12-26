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
import { toGtpCoord, type BoardPoint, type BoardStone, type ViewportBounds } from '../components/AuthorGoBoard';
import type { StoneColor } from '../types/curriculum';

export interface LivePollDoc {
  pollId: string;
  title: string;
  boardSize: number;
  toPlay: StoneColor;
  objective: string;
  stones: BoardStone[];
  lastMove?: BoardPoint | null;
  rightPoints: BoardPoint[];
  cropBounds?: ViewportBounds | null;
  active: boolean;
  revealToStudents: boolean;
  createdBy: string;
  updatedAt: Timestamp | null;
}

export interface LivePickDoc {
  pollId: string;
  studentUid: string;
  displayName: string;
  x: number;
  y: number;
  gtp: string;
  isCorrect: boolean | null;
  pickedAt: Timestamp | null;
}

function requireDb() {
  if (!db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env.local and add your Firebase keys.'
    );
  }
  return db;
}

function pollRef(classId: string) {
  return doc(requireDb(), 'classes', classId, 'livePolls', 'active');
}

function picksCol(classId: string) {
  return collection(requireDb(), 'classes', classId, 'livePolls', 'active', 'picks');
}

function mapPollDoc(data: Record<string, unknown>): LivePollDoc {
  return {
    pollId: typeof data.pollId === 'string' ? data.pollId : '',
    title: typeof data.title === 'string' ? data.title : 'Live Move Pick',
    boardSize: typeof data.boardSize === 'number' ? data.boardSize : 19,
    toPlay: data.toPlay === 'W' ? 'W' : 'B',
    objective: typeof data.objective === 'string' ? data.objective : '',
    stones: Array.isArray(data.stones) ? (data.stones as BoardStone[]) : [],
    lastMove:
      data.lastMove && typeof data.lastMove === 'object'
        ? (data.lastMove as BoardPoint)
        : null,
    rightPoints: Array.isArray(data.rightPoints)
      ? (data.rightPoints as BoardPoint[])
      : [],
    cropBounds:
      data.cropBounds && typeof data.cropBounds === 'object'
        ? (data.cropBounds as ViewportBounds)
        : null,
    active: Boolean(data.active),
    revealToStudents: Boolean(data.revealToStudents),
    createdBy: typeof data.createdBy === 'string' ? data.createdBy : '',
    updatedAt: (data.updatedAt as Timestamp | null) ?? null,
  };
}

function mapPickDoc(uid: string, data: Record<string, unknown>): LivePickDoc {
  return {
    pollId: typeof data.pollId === 'string' ? data.pollId : '',
    studentUid: uid,
    displayName:
      typeof data.displayName === 'string' ? data.displayName : 'Student',
    x: Number(data.x) || 0,
    y: Number(data.y) || 0,
    gtp: typeof data.gtp === 'string' ? data.gtp : '',
    isCorrect:
      typeof data.isCorrect === 'boolean' ? data.isCorrect : null,
    pickedAt: (data.pickedAt as Timestamp | null) ?? null,
  };
}

export function subscribeToLivePoll(
  classId: string,
  onData: (poll: LivePollDoc | null) => void,
  onError: (err: Error) => void
): Unsubscribe {
  return onSnapshot(
    pollRef(classId),
    (snap) => {
      if (!snap.exists()) {
        onData(null);
        return;
      }
      onData(mapPollDoc(snap.data() as Record<string, unknown>));
    },
    (err) => onError(err)
  );
}

export function subscribeToLivePicks(
  classId: string,
  pollId: string,
  onData: (picks: LivePickDoc[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  return onSnapshot(
    picksCol(classId),
    (snap) => {
      const list = snap.docs
        .map((d) => mapPickDoc(d.id, d.data() as Record<string, unknown>))
        .filter((p) => p.pollId === pollId);
      list.sort(
        (a, b) =>
          (a.pickedAt?.toMillis() ?? 0) - (b.pickedAt?.toMillis() ?? 0) ||
          a.displayName.localeCompare(b.displayName)
      );
      onData(list);
    },
    (err) => onError(err)
  );
}

export async function publishLivePoll(params: {
  classId: string;
  actorUid: string;
  title: string;
  boardSize: number;
  toPlay: StoneColor;
  objective?: string;
  stones: readonly BoardStone[];
  lastMove?: BoardPoint | null;
  rightPoints?: readonly BoardPoint[];
  cropBounds?: ViewportBounds | null;
}): Promise<string> {
  const pollId = `lp-${Date.now()}`;
  await setDoc(pollRef(params.classId), {
    pollId,
    title: params.title.trim() || 'Live Next Move',
    boardSize: params.boardSize,
    toPlay: params.toPlay,
    objective: (params.objective ?? '').trim(),
    stones: params.stones.map((s) => ({ x: s.x, y: s.y, color: s.color })),
    lastMove: params.lastMove ?? null,
    rightPoints: (params.rightPoints ?? []).map((p) => ({ x: p.x, y: p.y })),
    cropBounds: params.cropBounds ?? null,
    active: true,
    revealToStudents: false,
    createdBy: params.actorUid,
    updatedAt: serverTimestamp(),
  });
  return pollId;
}

export async function setLivePollReveal(
  classId: string,
  revealToStudents: boolean
): Promise<void> {
  await updateDoc(pollRef(classId), {
    revealToStudents,
    updatedAt: serverTimestamp(),
  });
}

export async function closeLivePoll(classId: string): Promise<void> {
  await updateDoc(pollRef(classId), {
    active: false,
    updatedAt: serverTimestamp(),
  });
}

export async function submitLivePick(params: {
  classId: string;
  poll: LivePollDoc;
  studentUid: string;
  displayName: string;
  x: number;
  y: number;
}): Promise<void> {
  const { classId, poll, studentUid, displayName, x, y } = params;
  const gtp = toGtpCoord(x, y, poll.boardSize);
  const isCorrect =
    poll.rightPoints.length > 0
      ? poll.rightPoints.some((p) => p.x === x && p.y === y)
      : null;

  await setDoc(doc(picksCol(classId), studentUid), {
    pollId: poll.pollId,
    displayName: displayName.trim() || 'Student',
    x,
    y,
    gtp,
    isCorrect,
    pickedAt: serverTimestamp(),
  });
}

export interface AggregatedPickMarker {
  x: number;
  y: number;
  count: number;
  names: string[];
  isCorrect: boolean | null;
}

/**
 * Groups individual student picks by intersection so the Go board renders
 * clean count/name badges (zero overlapping clutter when 5 kids pick the same point!).
 */
export function aggregatePicksByPoint(
  picks: readonly LivePickDoc[]
): AggregatedPickMarker[] {
  const map = new Map<string, AggregatedPickMarker>();
  for (const p of picks) {
    const k = `${p.x},${p.y}`;
    const existing = map.get(k);
    if (existing) {
      existing.count += 1;
      existing.names.push(p.displayName);
    } else {
      map.set(k, {
        x: p.x,
        y: p.y,
        count: 1,
        names: [p.displayName],
        isCorrect: p.isCorrect,
      });
    }
  }
  return Array.from(map.values());
}

import {
  doc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  updateDoc,
  type Timestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import type {
  BoardAnnotation,
  BoardMoveNumber,
  BoardPoint,
  BoardStone,
  ViewportBounds,
} from '../components/AuthorGoBoard';
import { db } from '../config/firebase';
import type { StoneColor } from '../types/curriculum';
import type { PuzzleSourceCategory } from '../types/puzzle';

export type ClassroomMode = 'lecture' | 'poll' | 'trial' | 'recap' | 'play';
export type MoveNumberMode = 'none' | 'last10' | 'all';

export interface ClassroomTrialMove {
  x: number;
  y: number;
  color: StoneColor;
  byUid: string;
  byName: string;
}

export interface ClassroomHandRaise {
  uid: string;
  displayName: string;
  atMs: number;
}

export interface ClassroomStarAnnouncement {
  id: string;
  studentUid: string;
  studentName: string;
  reason: string;
  atMs: number;
}

export interface LiveClassroomDoc {
  mode: ClassroomMode;
  lectureId: string | null;
  puzzleId: string | null;
  puzzleIndex: number;
  title: string;
  objective: string;
  sourceCategory: PuzzleSourceCategory | null;
  boardSize: number;
  toPlay: StoneColor;
  baseStones: BoardStone[];
  baseMoveNumbers: BoardMoveNumber[];
  baseLastMove: BoardPoint | null;
  cropBounds: ViewportBounds | null;
  trialMoves: ClassroomTrialMove[];
  /** Synced teacher demonstration markers (△, □, ○, ✕, A/B/C, 1/2/3). */
  markers: BoardAnnotation[];
  /** Synced move-number display mode on stones ('none' | 'last10' | 'all'). */
  moveNumberMode: MoveNumberMode;
  trialAllowedUid: string | null;
  trialAllowedName: string | null;
  handRaises: ClassroomHandRaise[];
  lastStarAward: ClassroomStarAnnouncement | null;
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

function liveClassroomRef(classId: string) {
  return doc(requireDb(), 'classes', classId, 'classroom', 'live');
}

function mapClassroomDoc(data: Record<string, unknown>): LiveClassroomDoc {
  const rawMode = data.mode;
  const mode: ClassroomMode =
    rawMode === 'poll' ||
    rawMode === 'trial' ||
    rawMode === 'recap' ||
    rawMode === 'play'
      ? rawMode
      : 'lecture';

  return {
    mode,
    lectureId: typeof data.lectureId === 'string' ? data.lectureId : null,
    puzzleId: typeof data.puzzleId === 'string' ? data.puzzleId : null,
    puzzleIndex: Number.isFinite(Number(data.puzzleIndex))
      ? Math.max(0, Math.floor(Number(data.puzzleIndex)))
      : 0,
    title: typeof data.title === 'string' ? data.title : '',
    objective: typeof data.objective === 'string' ? data.objective : '',
    sourceCategory:
      data.sourceCategory === 'teacher' ||
      data.sourceCategory === 'pro' ||
      data.sourceCategory === 'student'
        ? data.sourceCategory
        : null,
    boardSize:
      typeof data.boardSize === 'number' &&
      data.boardSize >= 2 &&
      data.boardSize <= 19
        ? data.boardSize
        : 19,
    toPlay: data.toPlay === 'W' ? 'W' : 'B',
    baseStones: Array.isArray(data.baseStones)
      ? (data.baseStones as BoardStone[])
      : [],
    baseMoveNumbers: Array.isArray(data.baseMoveNumbers)
      ? (data.baseMoveNumbers as BoardMoveNumber[]).filter(
          (m) =>
            m &&
            typeof m === 'object' &&
            typeof m.x === 'number' &&
            typeof m.y === 'number' &&
            typeof m.num === 'number'
        )
      : [],
    baseLastMove:
      data.baseLastMove && typeof data.baseLastMove === 'object'
        ? (data.baseLastMove as BoardPoint)
        : null,
    cropBounds:
      data.cropBounds && typeof data.cropBounds === 'object'
        ? (data.cropBounds as ViewportBounds)
        : null,
    trialMoves: Array.isArray(data.trialMoves)
      ? (data.trialMoves as ClassroomTrialMove[])
      : [],
    markers: Array.isArray(data.markers)
      ? (data.markers as BoardAnnotation[]).filter(
          (m) =>
            m &&
            typeof m === 'object' &&
            typeof m.x === 'number' &&
            typeof m.y === 'number' &&
            typeof m.kind === 'string'
        )
      : [],
    moveNumberMode:
      data.moveNumberMode === 'all' || data.moveNumberMode === 'last10'
        ? data.moveNumberMode
        : 'none',
    trialAllowedUid:
      typeof data.trialAllowedUid === 'string' ? data.trialAllowedUid : null,
    trialAllowedName:
      typeof data.trialAllowedName === 'string' ? data.trialAllowedName : null,
    handRaises: Array.isArray(data.handRaises)
      ? (data.handRaises as ClassroomHandRaise[])
      : [],
    lastStarAward:
      data.lastStarAward && typeof data.lastStarAward === 'object'
        ? (data.lastStarAward as ClassroomStarAnnouncement)
        : null,
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : '',
    updatedAt: (data.updatedAt as Timestamp | null) ?? null,
  };
}

export function subscribeToLiveClassroom(
  classId: string,
  onData: (doc: LiveClassroomDoc | null) => void,
  onError: (err: Error) => void
): Unsubscribe {
  return onSnapshot(
    liveClassroomRef(classId),
    (snap) => {
      if (!snap.exists()) {
        onData(null);
        return;
      }
      onData(mapClassroomDoc(snap.data() as Record<string, unknown>));
    },
    (err) => onError(err)
  );
}

/**
 * Pure Go replay of explicit B/W trial stones on top of baseStones.
 * Allows students/teachers to freely demonstrate either Black or White stones
 * while still handling standard Go captures cleanly.
 */
export function computeBoardWithTrialMoves(
  boardSize: number,
  baseStones: readonly BoardStone[],
  trialMoves: readonly ClassroomTrialMove[]
): {
  stones: BoardStone[];
  lastMove: BoardPoint | null;
} {
  const grid = new Map<string, StoneColor>();
  for (const s of baseStones) {
    if (s.x >= 0 && s.x < boardSize && s.y >= 0 && s.y < boardSize) {
      grid.set(`${s.x},${s.y}`, s.color);
    }
  }

  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  const getGroupAndLiberties = (startX: number, startY: number) => {
    const color = grid.get(`${startX},${startY}`);
    if (!color) return { group: [] as string[], liberties: 0 };
    const visited = new Set<string>();
    const liberties = new Set<string>();
    const stack: [number, number][] = [[startX, startY]];
    while (stack.length > 0) {
      const [cx, cy] = stack.pop()!;
      const k = `${cx},${cy}`;
      if (visited.has(k)) continue;
      visited.add(k);
      for (const [dx, dy] of dirs) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || nx >= boardSize || ny < 0 || ny >= boardSize) continue;
        const nk = `${nx},${ny}`;
        const nc = grid.get(nk);
        if (!nc) {
          liberties.add(nk);
        } else if (nc === color && !visited.has(nk)) {
          stack.push([nx, ny]);
        }
      }
    }
    return { group: Array.from(visited), liberties: liberties.size };
  };

  let lastMove: BoardPoint | null = null;
  for (const m of trialMoves) {
    if (m.x < 0 || m.x >= boardSize || m.y < 0 || m.y >= boardSize) continue;
    const key = `${m.x},${m.y}`;
    if (grid.has(key)) continue;

    grid.set(key, m.color);
    const opp: StoneColor = m.color === 'B' ? 'W' : 'B';

    // Capture any zero-liberty opponent neighbor groups
    for (const [dx, dy] of dirs) {
      const nx = m.x + dx;
      const ny = m.y + dy;
      if (nx < 0 || nx >= boardSize || ny < 0 || ny >= boardSize) continue;
      if (grid.get(`${nx},${ny}`) === opp) {
        const { group, liberties } = getGroupAndLiberties(nx, ny);
        if (liberties === 0) {
          for (const gk of group) grid.delete(gk);
        }
      }
    }

    // Prevent pure suicide
    const own = getGroupAndLiberties(m.x, m.y);
    if (own.liberties === 0) {
      grid.delete(key);
      continue;
    }

    lastMove = { x: m.x, y: m.y };
  }

  const stones: BoardStone[] = [];
  for (const [k, color] of grid.entries()) {
    const [xs, ys] = k.split(',');
    stones.push({ x: Number(xs), y: Number(ys), color });
  }
  return { stones, lastMove };
}

export async function publishClassroomBoard(params: {
  classId: string;
  actorUid: string;
  mode?: ClassroomMode;
  /** Set true only when intentionally switching out of an active recap/play session. */
  forceMode?: boolean;
  lectureId?: string | null;
  puzzleId?: string | null;
  puzzleIndex?: number;
  title: string;
  objective?: string;
  sourceCategory?: PuzzleSourceCategory | null;
  boardSize: number;
  toPlay: StoneColor;
  baseStones: readonly BoardStone[];
  baseMoveNumbers?: readonly BoardMoveNumber[];
  baseLastMove?: BoardPoint | null;
  cropBounds?: ViewportBounds | null;
  preserveMoveNumberMode?: MoveNumberMode;
  preserveHandRaises?: readonly ClassroomHandRaise[];
  preserveLastStar?: ClassroomStarAnnouncement | null;
}): Promise<void> {
  const firestore = requireDb();
  const ref = liveClassroomRef(params.classId);

  // Atomic transaction: preserves concurrent student handRaises/stars (Codex P1-04) AND
  // protects running recap/play sessions from being accidentally terminated by board clicks (Claude P0-4).
  await runTransaction(firestore, async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.exists()
      ? mapClassroomDoc(snap.data() as Record<string, unknown>)
      : null;

    const requestedMode = params.mode ?? 'lecture';
    const keepRunningMode =
      !params.forceMode &&
      existing &&
      (existing.mode === 'recap' || existing.mode === 'play') &&
      requestedMode === 'lecture';
    const nextMode: ClassroomMode = keepRunningMode
      ? existing.mode
      : requestedMode;

    const nextHandRaises = existing
      ? existing.handRaises
      : params.preserveHandRaises
        ? [...params.preserveHandRaises]
        : [];
    const nextLastStar = existing
      ? existing.lastStarAward
      : params.preserveLastStar ?? null;

    tx.set(ref, {
      mode: nextMode,
      lectureId: params.lectureId ?? null,
      puzzleId: params.puzzleId ?? null,
      puzzleIndex: params.puzzleIndex ?? 0,
      title: params.title.trim(),
      objective: (params.objective ?? '').trim(),
      sourceCategory: params.sourceCategory ?? null,
      boardSize: params.boardSize,
      toPlay: params.toPlay,
      baseStones: params.baseStones.map((s) => ({
        x: s.x,
        y: s.y,
        color: s.color,
      })),
      baseMoveNumbers: params.baseMoveNumbers
        ? params.baseMoveNumbers.map((m) => ({ x: m.x, y: m.y, num: m.num }))
        : [],
      baseLastMove: params.baseLastMove ?? null,
      cropBounds: params.cropBounds ?? null,
      trialMoves: [],
      markers: [],
      moveNumberMode:
        params.preserveMoveNumberMode ?? existing?.moveNumberMode ?? 'none',
      trialAllowedUid: null,
      trialAllowedName: null,
      handRaises: nextHandRaises,
      lastStarAward: nextLastStar,
      updatedBy: params.actorUid,
      updatedAt: serverTimestamp(),
    });
  });
}

export async function setClassroomMode(
  classId: string,
  actorUid: string,
  mode: ClassroomMode
): Promise<void> {
  await updateDoc(liveClassroomRef(classId), {
    mode,
    updatedBy: actorUid,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Narrow view-only crop patch (Local Zoom <-> Full Board) that NEVER wipes
 * active trial stones, board markers, or student trial permission (Codex M7).
 */
export async function updateClassroomCropBounds(
  classId: string,
  actorUid: string,
  cropBounds: ViewportBounds | null
): Promise<void> {
  await updateDoc(liveClassroomRef(classId), {
    cropBounds: cropBounds ?? null,
    updatedBy: actorUid,
    updatedAt: serverTimestamp(),
  });
}

export async function setClassroomMoveNumberMode(
  classId: string,
  actorUid: string,
  moveNumberMode: MoveNumberMode
): Promise<void> {
  await updateDoc(liveClassroomRef(classId), {
    moveNumberMode,
    updatedBy: actorUid,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Computes visible move numbers for currently surviving stones on the board.
 * Combines baseMoveNumbers (from SGF/variation) with sequential trialMoves.
 */
export function computeVisibleMoveNumbers(
  stones: readonly BoardStone[],
  baseMoveNumbers: readonly BoardMoveNumber[],
  trialMoves: readonly ClassroomTrialMove[],
  mode: MoveNumberMode
): BoardMoveNumber[] {
  if (mode === 'none') return [];
  const alive = new Set(stones.map((s) => `${s.x},${s.y}`));
  const byKey = new Map<string, BoardMoveNumber>();
  let maxNum = 0;

  for (const m of baseMoveNumbers) {
    if (m.num > maxNum) maxNum = m.num;
    const key = `${m.x},${m.y}`;
    if (alive.has(key)) {
      byKey.set(key, { x: m.x, y: m.y, num: m.num });
    }
  }

  for (const tm of trialMoves) {
    maxNum += 1;
    const key = `${tm.x},${tm.y}`;
    if (alive.has(key)) {
      byKey.set(key, { x: tm.x, y: tm.y, num: maxNum });
    }
  }

  const all = Array.from(byKey.values());
  if (mode === 'last10') {
    const cutoff = Math.max(0, maxNum - 10);
    return all.filter((m) => m.num > cutoff);
  }
  return all;
}

export async function toggleHandRaise(
  classId: string,
  studentUid: string,
  displayName: string,
  raise: boolean
): Promise<void> {
  const ref = liveClassroomRef(classId);
  await runTransaction(requireDb(), async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) return;
    const current = mapClassroomDoc(snap.data() as Record<string, unknown>);
    const filtered = current.handRaises.filter((h) => h.uid !== studentUid);
    const next = raise
      ? [
          ...filtered,
          {
            uid: studentUid,
            displayName: displayName.trim() || 'Student',
            atMs: Date.now(),
          },
        ]
      : filtered;
    tx.update(ref, {
      handRaises: next,
      updatedBy: studentUid,
      updatedAt: serverTimestamp(),
    });
  });
}

export async function grantStudentTrial(
  classId: string,
  actorUid: string,
  studentUid: string,
  studentName: string
): Promise<void> {
  const ref = liveClassroomRef(classId);
  await runTransaction(requireDb(), async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) return;
    const current = mapClassroomDoc(snap.data() as Record<string, unknown>);
    const remainingHands = current.handRaises.filter(
      (h) => h.uid !== studentUid
    );
    tx.update(ref, {
      mode: 'trial',
      trialAllowedUid: studentUid,
      trialAllowedName: studentName.trim() || 'Student',
      handRaises: remainingHands,
      updatedBy: actorUid,
      updatedAt: serverTimestamp(),
    });
  });
}

export async function revokeStudentTrial(
  classId: string,
  actorUid: string,
  resetBoard = true
): Promise<void> {
  const patch: Record<string, unknown> = {
    mode: 'lecture',
    trialAllowedUid: null,
    trialAllowedName: null,
    updatedBy: actorUid,
    updatedAt: serverTimestamp(),
  };
  if (resetBoard) {
    patch.trialMoves = [];
  }
  await updateDoc(liveClassroomRef(classId), patch);
}

export async function appendTrialMove(
  classId: string,
  actorUid: string,
  actorName: string,
  move: { x: number; y: number; color: StoneColor }
): Promise<void> {
  const ref = liveClassroomRef(classId);
  await runTransaction(requireDb(), async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) return;
    const current = mapClassroomDoc(snap.data() as Record<string, unknown>);
    if (current.trialMoves.length >= 120) return;

    // Verify point is currently empty on the computed board
    const computed = computeBoardWithTrialMoves(
      current.boardSize,
      current.baseStones,
      current.trialMoves
    );
    if (computed.stones.some((s) => s.x === move.x && s.y === move.y)) {
      return;
    }

    const nextMoves: ClassroomTrialMove[] = [
      ...current.trialMoves,
      {
        x: move.x,
        y: move.y,
        color: move.color,
        byUid: actorUid,
        byName: actorName.trim() || 'Player',
      },
    ];
    tx.update(ref, {
      trialMoves: nextMoves,
      updatedBy: actorUid,
      updatedAt: serverTimestamp(),
    });
  });
}

export async function undoTrialMove(
  classId: string,
  actorUid: string
): Promise<void> {
  const ref = liveClassroomRef(classId);
  await runTransaction(requireDb(), async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) return;
    const current = mapClassroomDoc(snap.data() as Record<string, unknown>);
    if (current.trialMoves.length === 0) return;
    tx.update(ref, {
      trialMoves: current.trialMoves.slice(0, -1),
      updatedBy: actorUid,
      updatedAt: serverTimestamp(),
    });
  });
}

export async function resetTrialMoves(
  classId: string,
  actorUid: string
): Promise<void> {
  await updateDoc(liveClassroomRef(classId), {
    trialMoves: [],
    markers: [],
    updatedBy: actorUid,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Toggles or sets a live teacher annotation marker (△, □, ○, ✕, A/B/C, 1/2/3) on (x, y).
 * Clicking an intersection that already has a marker removes it cleanly.
 */
export async function toggleClassroomMarker(
  classId: string,
  actorUid: string,
  marker: BoardAnnotation
): Promise<void> {
  const ref = liveClassroomRef(classId);
  await runTransaction(requireDb(), async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) return;
    const current = mapClassroomDoc(snap.data() as Record<string, unknown>);
    const existsAtPoint = current.markers.some(
      (m) => m.x === marker.x && m.y === marker.y
    );
    const filtered = current.markers.filter(
      (m) => !(m.x === marker.x && m.y === marker.y)
    );
    const next = existsAtPoint
      ? filtered
      : [
          ...filtered,
          {
            x: marker.x,
            y: marker.y,
            kind: marker.kind,
            ...(marker.text ? { text: marker.text } : {}),
          },
        ];
    tx.update(ref, {
      markers: next,
      updatedBy: actorUid,
      updatedAt: serverTimestamp(),
    });
  });
}

/**
 * Clears all teacher annotation markers without touching the stones on the board.
 */
export async function clearClassroomMarkers(
  classId: string,
  actorUid: string
): Promise<void> {
  await updateDoc(liveClassroomRef(classId), {
    markers: [],
    updatedBy: actorUid,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Erases a stone at (x, y) from either trialMoves or baseStones (handy for blank-board setup!).
 */
export async function eraseClassroomStone(
  classId: string,
  actorUid: string,
  x: number,
  y: number
): Promise<void> {
  const ref = liveClassroomRef(classId);
  await runTransaction(requireDb(), async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) return;
    const current = mapClassroomDoc(snap.data() as Record<string, unknown>);
    const nextTrial = current.trialMoves.filter(
      (m) => !(m.x === x && m.y === y)
    );
    const nextBase = current.baseStones.filter(
      (s) => !(s.x === x && s.y === y)
    );
    if (
      nextTrial.length === current.trialMoves.length &&
      nextBase.length === current.baseStones.length
    ) {
      return;
    }
    tx.update(ref, {
      trialMoves: nextTrial,
      baseStones: nextBase,
      updatedBy: actorUid,
      updatedAt: serverTimestamp(),
    });
  });
}

export async function invertClassroomBoardColors(
  classId: string,
  actorUid: string
): Promise<void> {
  const ref = liveClassroomRef(classId);
  await runTransaction(requireDb(), async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) return;
    const current = mapClassroomDoc(snap.data() as Record<string, unknown>);
    const flip = (c: StoneColor): StoneColor => (c === 'B' ? 'W' : 'B');
    tx.update(ref, {
      toPlay: flip(current.toPlay),
      baseStones: current.baseStones.map((s) => ({
        ...s,
        color: flip(s.color),
      })),
      trialMoves: current.trialMoves.map((m) => ({
        ...m,
        color: flip(m.color),
      })),
      updatedBy: actorUid,
      updatedAt: serverTimestamp(),
    });
  });
}

export async function announceClassroomStar(
  classId: string,
  actorUid: string,
  studentUid: string,
  studentName: string,
  reason: string
): Promise<void> {
  const ref = liveClassroomRef(classId);
  await runTransaction(requireDb(), async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) return;
    tx.update(ref, {
      lastStarAward: {
        id: `star-${Date.now()}-${studentUid}`,
        studentUid,
        studentName: studentName.trim() || 'Student',
        reason: reason.trim(),
        atMs: Date.now(),
      },
      updatedBy: actorUid,
      updatedAt: serverTimestamp(),
    });
  });
}

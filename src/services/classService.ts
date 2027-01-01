import {
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import { db } from '../config/firebase';
import { SCALE_CONFIG } from '../config/scaleConfig';
import { normalizeTaughtLevel } from '../lib/puzzleTags';
import { sanitizeHttpUrl } from '../lib/studentClassState';
import type {
  ClassDoc,
  ClassPreparedGameRef,
  CreateClassInput,
  CurriculumTier,
  UpdateClassInput,
  UserProfile,
} from '../types/models';

function requireDb() {
  if (!db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env.local and add your Firebase keys.'
    );
  }
  return db;
}

function parsePreparedGames(raw: unknown): ClassPreparedGameRef[] {
  if (!Array.isArray(raw)) return [];
  const out: ClassPreparedGameRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const refId = typeof obj.refId === 'string' ? obj.refId.trim() : '';
    const source =
      obj.source === 'class_game' ? 'class_game' : 'original_doc';
    const category =
      obj.category === 'student' ||
      obj.category === 'pro' ||
      obj.category === 'teacher'
        ? obj.category
        : 'student';
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    if (!refId || !title || seen.has(`${source}:${refId}`)) continue;
    seen.add(`${source}:${refId}`);
    out.push({
      refId,
      source,
      category,
      title,
      ...(typeof obj.eventName === 'string' && obj.eventName.trim()
        ? { eventName: obj.eventName.trim() }
        : {}),
      ...(typeof obj.result === 'string' && obj.result.trim()
        ? { result: obj.result.trim() }
        : {}),
      ...(typeof obj.fileName === 'string' && obj.fileName.trim()
        ? { fileName: obj.fileName.trim() }
        : {}),
    });
  }
  return out;
}

function parseOptionalIntRange(
  raw: unknown,
  min: number,
  max: number
): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return undefined;
  if (raw < min || raw > max) return undefined;
  return raw;
}

function mapClassDoc(id: string, data: Record<string, unknown>): ClassDoc {
  const tier: CurriculumTier = normalizeTaughtLevel(data.tier) ?? 'beginner';
  const weeklyPlayTarget = parseOptionalIntRange(data.weeklyPlayTarget, 1, 14);
  const captureGoTarget =
    data.captureGoTarget === null
      ? null
      : parseOptionalIntRange(data.captureGoTarget, 1, 20);
  const igsUrl =
    typeof data.igsUrl === 'string' && sanitizeHttpUrl(data.igsUrl)
      ? sanitizeHttpUrl(data.igsUrl)
      : undefined;

  return {
    id,
    name: typeof data.name === 'string' ? data.name : 'Untitled Class',
    teacherId: typeof data.teacherId === 'string' ? data.teacherId : '',
    tier,
    studentIds: Array.isArray(data.studentIds)
      ? data.studentIds.filter((v): v is string => typeof v === 'string')
      : [],
    assignedLectureIds: Array.isArray(data.assignedLectureIds)
      ? data.assignedLectureIds.filter((v): v is string => typeof v === 'string')
      : [],
    preparedGames: parsePreparedGames(data.preparedGames),
    zoomLink: typeof data.zoomLink === 'string' ? data.zoomLink : '',
    igsHomeworkNote:
      typeof data.igsHomeworkNote === 'string' ? data.igsHomeworkNote : '',
    ...(igsUrl !== undefined ? { igsUrl } : {}),
    ...(weeklyPlayTarget !== undefined ? { weeklyPlayTarget } : {}),
    ...(captureGoTarget !== undefined ? { captureGoTarget } : {}),
    joinCode: typeof data.joinCode === 'string' && data.joinCode.trim()
      ? data.joinCode.trim()
      : undefined,
    isLive: Boolean(data.isLive),
    archived: Boolean(data.archived),
    createdAt: (data.createdAt as ClassDoc['createdAt']) ?? null,
    updatedAt: (data.updatedAt as ClassDoc['updatedAt']) ?? null,
  };
}

/**
 * Subscribe to classes visible to the current active user:
 * - admin: all classes
 * - teacher: classes where teacherId == uid
 * - student: classes where studentIds array-contains uid (single source of truth)
 */
export function subscribeToClassesForUser(
  profile: UserProfile,
  onData: (classes: ClassDoc[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const firestore = requireDb();
  const classesCol = collection(firestore, 'classes');

  let q;
  if (profile.role === 'admin') {
    q = classesCol;
  } else if (profile.role === 'teacher') {
    q = query(classesCol, where('teacherId', '==', profile.uid));
  } else {
    q = query(classesCol, where('studentIds', 'array-contains', profile.uid));
  }

  return onSnapshot(
    q,
    (snapshot) => {
      const list = snapshot.docs
        .map((d) => mapClassDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => {
          const aMs = a.createdAt?.toMillis() ?? 0;
          const bMs = b.createdAt?.toMillis() ?? 0;
          return bMs - aMs;
        });
      onData(list);
    },
    (error) => onError(error)
  );
}

export function subscribeToClass(
  classId: string,
  onData: (classDoc: ClassDoc | null) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const firestore = requireDb();
  return onSnapshot(
    doc(firestore, 'classes', classId),
    (snap) => {
      if (!snap.exists()) {
        onData(null);
        return;
      }
      onData(mapClassDoc(snap.id, snap.data() as Record<string, unknown>));
    },
    (error) => onError(error)
  );
}

export async function createClass(input: CreateClassInput): Promise<string> {
  const firestore = requireDb();
  const payload: Record<string, unknown> = {
    schemaVersion: SCALE_CONFIG.SCHEMA_VERSION,
    name: input.name.trim(),
    teacherId: input.teacherId,
    tier: input.tier,
    studentIds: [],
    assignedLectureIds: [],
    preparedGames: [],
    zoomLink: input.zoomLink?.trim() ?? '',
    igsHomeworkNote: input.igsHomeworkNote?.trim() ?? '',
    ...(sanitizeHttpUrl(input.igsUrl)
      ? { igsUrl: sanitizeHttpUrl(input.igsUrl) }
      : {}),
    ...(typeof input.weeklyPlayTarget === 'number' &&
    Number.isInteger(input.weeklyPlayTarget) &&
    input.weeklyPlayTarget >= 1 &&
    input.weeklyPlayTarget <= 14
      ? { weeklyPlayTarget: input.weeklyPlayTarget }
      : {}),
    ...(input.captureGoTarget === null ||
    (typeof input.captureGoTarget === 'number' &&
      Number.isInteger(input.captureGoTarget) &&
      input.captureGoTarget >= 1 &&
      input.captureGoTarget <= 20)
      ? { captureGoTarget: input.captureGoTarget }
      : {}),
    isLive: false,
    archived: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  const cleanJoinCode = input.joinCode?.trim();
  if (cleanJoinCode) {
    payload.joinCode = cleanJoinCode.toUpperCase();
  }

  const ref = await addDoc(collection(firestore, 'classes'), payload);
  return ref.id;
}

export async function updateClass(
  classId: string,
  input: UpdateClassInput
): Promise<void> {
  const firestore = requireDb();
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };

  if (input.name !== undefined) payload.name = input.name.trim();
  if (input.teacherId !== undefined) payload.teacherId = input.teacherId;
  if (input.tier !== undefined) payload.tier = input.tier;
  if (input.zoomLink !== undefined) payload.zoomLink = input.zoomLink.trim();
  if (input.igsHomeworkNote !== undefined) {
    payload.igsHomeworkNote = input.igsHomeworkNote.trim();
  }
  if (input.igsUrl !== undefined) {
    payload.igsUrl = sanitizeHttpUrl(input.igsUrl);
  }
  if (input.weeklyPlayTarget !== undefined && Number.isFinite(input.weeklyPlayTarget)) {
    const cleanTarget = Math.max(1, Math.min(14, Math.floor(input.weeklyPlayTarget)));
    payload.weeklyPlayTarget = cleanTarget;
  }
  if (input.captureGoTarget !== undefined) {
    payload.captureGoTarget =
      input.captureGoTarget === null || !Number.isFinite(input.captureGoTarget)
        ? null
        : Math.max(1, Math.min(20, Math.floor(input.captureGoTarget)));
  }
  if (input.joinCode !== undefined) {
    payload.joinCode = input.joinCode.trim().toUpperCase();
  }
  if (input.assignedLectureIds !== undefined) {
    payload.assignedLectureIds = input.assignedLectureIds;
  }
  if (input.preparedGames !== undefined) {
    payload.preparedGames = input.preparedGames;
  }
  if (input.isLive !== undefined) payload.isLive = input.isLive;
  if (input.archived !== undefined) payload.archived = input.archived;

  await updateDoc(doc(firestore, 'classes', classId), payload);
}

export async function addStudentToClass(
  classId: string,
  studentUid: string
): Promise<void> {
  const firestore = requireDb();
  await updateDoc(doc(firestore, 'classes', classId), {
    studentIds: arrayUnion(studentUid),
    updatedAt: serverTimestamp(),
  });
}

export async function removeStudentFromClass(
  classId: string,
  studentUid: string
): Promise<void> {
  const firestore = requireDb();
  await updateDoc(doc(firestore, 'classes', classId), {
    studentIds: arrayRemove(studentUid),
    updatedAt: serverTimestamp(),
  });
}

export async function assignLectureToClass(
  classId: string,
  lectureId: string
): Promise<void> {
  const firestore = requireDb();
  await updateDoc(doc(firestore, 'classes', classId), {
    assignedLectureIds: arrayUnion(lectureId),
    updatedAt: serverTimestamp(),
  });
}

export async function unassignLectureFromClass(
  classId: string,
  lectureId: string
): Promise<void> {
  const firestore = requireDb();
  await updateDoc(doc(firestore, 'classes', classId), {
    assignedLectureIds: arrayRemove(lectureId),
    updatedAt: serverTimestamp(),
  });
}

function sanitizePreparedGameRef(
  item: ClassPreparedGameRef
): ClassPreparedGameRef {
  return {
    refId: item.refId.trim(),
    source: item.source,
    category: item.category,
    title: item.title.trim(),
    ...(item.eventName?.trim() ? { eventName: item.eventName.trim() } : {}),
    ...(item.result?.trim() ? { result: item.result.trim() } : {}),
    ...(item.fileName?.trim() ? { fileName: item.fileName.trim() } : {}),
  };
}

/**
 * Adds a lightweight SGF pointer to a class's live-lesson prep tray (stores 0 SGF bytes).
 */
export async function addPreparedGameToClass(
  classId: string,
  existing: readonly ClassPreparedGameRef[],
  gameRef: ClassPreparedGameRef
): Promise<ClassPreparedGameRef[]> {
  const clean = sanitizePreparedGameRef(gameRef);
  const filtered = existing.filter(
    (g) => !(g.refId === clean.refId && g.source === clean.source)
  );
  const next = [...filtered, clean];
  await updateClass(classId, { preparedGames: next });
  return next;
}

/**
 * Removes a single SGF pointer from a class's live-lesson prep tray.
 */
export async function removePreparedGameFromClass(
  classId: string,
  existing: readonly ClassPreparedGameRef[],
  refId: string,
  source: 'original_doc' | 'class_game'
): Promise<ClassPreparedGameRef[]> {
  const next = existing.filter(
    (g) => !(g.refId === refId && g.source === source)
  );
  await updateClass(classId, { preparedGames: next });
  return next;
}

/**
 * Clears all prepped SGF pointers from a class's prep tray.
 */
export async function clearPreparedGamesFromClass(
  classId: string
): Promise<void> {
  await updateClass(classId, { preparedGames: [] });
}

/**
 * Atomically transfer a student between two classes using a single Firestore writeBatch.
 * Single source of truth: updates studentIds[] on the old and new class documents only.
 */
export async function transferStudentBetweenClasses(params: {
  studentUid: string;
  fromClassId: string;
  toClassId: string;
}): Promise<void> {
  const { studentUid, fromClassId, toClassId } = params;
  if (fromClassId === toClassId) {
    throw new Error('Source and destination classes must be different.');
  }

  const firestore = requireDb();
  const batch = writeBatch(firestore);

  batch.update(doc(firestore, 'classes', fromClassId), {
    studentIds: arrayRemove(studentUid),
    updatedAt: serverTimestamp(),
  });

  batch.update(doc(firestore, 'classes', toClassId), {
    studentIds: arrayUnion(studentUid),
    updatedAt: serverTimestamp(),
  });

  await batch.commit();
}

/**
 * Admin-only hard delete for unused or test class documents.
 * Also removes singleton live subdocuments (classroom/live, livePolls/active, warmups/active)
 * so deleting a class leaves zero orphaned realtime state.
 */
export async function deleteClass(classId: string): Promise<void> {
  const firestore = requireDb();
  await Promise.allSettled([
    deleteDoc(doc(firestore, 'classes', classId, 'classroom', 'live')),
    deleteDoc(doc(firestore, 'classes', classId, 'livePolls', 'active')),
    deleteDoc(doc(firestore, 'classes', classId, 'warmups', 'active')),
  ]);
  await deleteDoc(doc(firestore, 'classes', classId));
}

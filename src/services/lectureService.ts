import {
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  serverTimestamp,
  updateDoc,
  where,
  type Timestamp,
} from 'firebase/firestore';
import { db } from '../config/firebase';
import {
  normalizeLegacyLevel,
  PUZZLE_LEVELS,
  PUZZLE_STAGES,
} from '../lib/puzzleTags';
import type { PuzzleLevel, PuzzleStage } from '../types/puzzle';

export interface LectureFeaturedGameRef {
  /** Firestore doc ID in originalGames/{gameKey} */
  gameKey: string;
  /** Strictly 'pro' or 'teacher' — student games belong in class prep, NEVER reusable lectures. */
  category: 'pro' | 'teacher';
  title: string;
  eventName?: string;
  result?: string;
  fileName?: string;
}

export interface LectureDoc {
  id: string;
  title: string;
  level: PuzzleLevel;
  stage?: PuzzleStage;
  /** Guojuan IGS-style curriculum module/group (e.g. "Opening Principles", "Life & Death"). */
  moduleName: string;
  /** Optional 5x5 Curriculum Matrix unit ID (e.g. "beginner-opening"). */
  unitId?: string | null;
  /** Ordered puzzle IDs referencing problemPool/{puzzleId}. */
  puzzleIds: string[];
  /** Lightweight pointers to Pro/Teacher SGFs for in-lecture game appreciation (0 SGF bytes stored). */
  featuredGames: LectureFeaturedGameRef[];
  teacherNotes: string;
  igsHomeworkUrl: string;
  igsHomeworkNote: string;
  order: number;
  published: boolean;
  /** True for standardized school-wide Master Syllabus templates (protected from non-admin edits). */
  isTemplate?: boolean;
  /** References the Master Syllabus template ID when cloned & customized for a class. */
  templateId?: string | null;
  /** Optional class ID when customized specifically for one class. */
  classId?: string | null;
  createdBy: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface CreateLectureInput {
  title: string;
  level: PuzzleLevel;
  stage?: PuzzleStage;
  moduleName: string;
  unitId?: string | null;
  puzzleIds?: string[];
  featuredGames?: LectureFeaturedGameRef[];
  teacherNotes?: string;
  igsHomeworkUrl?: string;
  igsHomeworkNote?: string;
  order?: number;
  published?: boolean;
  isTemplate?: boolean;
  templateId?: string | null;
  classId?: string | null;
}

export interface UpdateLectureInput {
  title?: string;
  level?: PuzzleLevel;
  stage?: PuzzleStage | null;
  moduleName?: string;
  unitId?: string | null;
  puzzleIds?: string[];
  featuredGames?: LectureFeaturedGameRef[];
  teacherNotes?: string;
  igsHomeworkUrl?: string;
  igsHomeworkNote?: string;
  order?: number;
  published?: boolean;
  isTemplate?: boolean;
}

function requireDb() {
  if (!db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env.local and add your Firebase keys.'
    );
  }
  return db;
}

function parseFeaturedGames(raw: unknown): LectureFeaturedGameRef[] {
  if (!Array.isArray(raw)) return [];
  const out: LectureFeaturedGameRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const gameKey = typeof obj.gameKey === 'string' ? obj.gameKey.trim() : '';
    const category = obj.category === 'teacher' ? 'teacher' : obj.category === 'pro' ? 'pro' : null;
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    if (!gameKey || !category || !title || seen.has(gameKey)) continue;
    seen.add(gameKey);
    out.push({
      gameKey,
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

function mapLectureDoc(id: string, data: Record<string, unknown>): LectureDoc {
  const level: PuzzleLevel = normalizeLegacyLevel(data.level) ?? 'beginner';

  const stage: PuzzleStage | undefined =
    typeof data.stage === 'string' &&
    (PUZZLE_STAGES as readonly string[]).includes(data.stage)
      ? (data.stage as PuzzleStage)
      : undefined;

  return {
    id,
    title: typeof data.title === 'string' ? data.title : 'Untitled Lecture',
    level,
    stage,
    moduleName:
      typeof data.moduleName === 'string' && data.moduleName.trim()
        ? data.moduleName.trim()
        : 'General',
    unitId:
      typeof data.unitId === 'string' && data.unitId.trim()
        ? data.unitId.trim()
        : null,
    puzzleIds: Array.isArray(data.puzzleIds)
      ? data.puzzleIds.filter((v): v is string => typeof v === 'string')
      : [],
    featuredGames: parseFeaturedGames(data.featuredGames),
    teacherNotes:
      typeof data.teacherNotes === 'string' ? data.teacherNotes : '',
    igsHomeworkUrl:
      typeof data.igsHomeworkUrl === 'string' ? data.igsHomeworkUrl : '',
    igsHomeworkNote:
      typeof data.igsHomeworkNote === 'string' ? data.igsHomeworkNote : '',
    order: typeof data.order === 'number' && Number.isFinite(data.order) ? data.order : 1,
    published: Boolean(data.published),
    isTemplate: Boolean(data.isTemplate),
    templateId:
      typeof data.templateId === 'string' && data.templateId.trim()
        ? data.templateId.trim()
        : null,
    classId:
      typeof data.classId === 'string' && data.classId.trim()
        ? data.classId.trim()
        : null,
    createdBy: typeof data.createdBy === 'string' ? data.createdBy : '',
    createdAt: (data.createdAt as Timestamp | null) ?? null,
    updatedAt: (data.updatedAt as Timestamp | null) ?? null,
  };
}

/**
 * Spark-safe on-demand lecture list fetch (getDocs).
 * Students automatically query published == true; teachers/admins see all lectures.
 */
export async function listLectures(options?: {
  level?: PuzzleLevel;
  onlyPublished?: boolean;
}): Promise<LectureDoc[]> {
  const firestore = requireDb();
  const col = collection(firestore, 'lectures');

  let q;
  if (options?.onlyPublished) {
    q = query(col, where('published', '==', true));
  } else if (options?.level) {
    q = query(col, where('level', '==', options.level));
  } else {
    q = col;
  }

  const snap = await getDocs(q);
  const levelOrder = new Map<PuzzleLevel, number>(
    PUZZLE_LEVELS.map((lvl, idx) => [lvl, idx])
  );

  return snap.docs
    .map((d) => mapLectureDoc(d.id, d.data() as Record<string, unknown>))
    .filter((lec) => {
      if (options?.level && lec.level !== options.level) return false;
      if (options?.onlyPublished && !lec.published) return false;
      return true;
    })
    .sort((a, b) => {
      const la = levelOrder.get(a.level) ?? 99;
      const lb = levelOrder.get(b.level) ?? 99;
      if (la !== lb) return la - lb;
      const modCmp = a.moduleName.localeCompare(b.moduleName);
      if (modCmp !== 0) return modCmp;
      if (a.order !== b.order) return a.order - b.order;
      return a.title.localeCompare(b.title);
    });
}

export async function createLecture(
  input: CreateLectureInput,
  actorUid: string
): Promise<string> {
  const firestore = requireDb();
  const payload: Record<string, unknown> = {
    title: input.title.trim(),
    level: input.level,
    moduleName: input.moduleName.trim() || 'General',
    unitId: input.unitId?.trim() || null,
    puzzleIds: Array.isArray(input.puzzleIds) ? [...input.puzzleIds] : [],
    featuredGames: Array.isArray(input.featuredGames)
      ? parseFeaturedGames(input.featuredGames)
      : [],
    teacherNotes: input.teacherNotes?.trim() ?? '',
    igsHomeworkUrl: input.igsHomeworkUrl?.trim() ?? '',
    igsHomeworkNote: input.igsHomeworkNote?.trim() ?? '',
    order: input.order ?? 1,
    published: Boolean(input.published),
    isTemplate: Boolean(input.isTemplate),
    templateId: input.templateId?.trim() || null,
    classId: input.classId?.trim() || null,
    createdBy: actorUid,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (input.stage) payload.stage = input.stage;

  const ref = await addDoc(collection(firestore, 'lectures'), payload);
  return ref.id;
}

/**
 * Clones a standardized Master Syllabus template into a customizable teacher/class copy
 * preserving all puzzles, notes, IGS homework links, and linking back via templateId.
 */
export async function cloneLectureTemplate(input: {
  template: LectureDoc;
  targetClassId?: string | null;
  targetClassName?: string | null;
  actorUid: string;
  published?: boolean;
}): Promise<string> {
  const suffix = input.targetClassName?.trim()
    ? ` (${input.targetClassName.trim()})`
    : '';
  return createLecture(
    {
      title: `${input.template.title}${suffix}`,
      level: input.template.level,
      stage: input.template.stage,
      moduleName: input.template.moduleName,
      unitId: input.template.unitId ?? null,
      puzzleIds: [...input.template.puzzleIds],
      featuredGames: [...input.template.featuredGames],
      teacherNotes: input.template.teacherNotes,
      igsHomeworkUrl: input.template.igsHomeworkUrl,
      igsHomeworkNote: input.template.igsHomeworkNote,
      order: input.template.order,
      published: input.published ?? true,
      isTemplate: false,
      templateId: input.template.id,
      classId: input.targetClassId ?? null,
    },
    input.actorUid
  );
}

export async function updateLecture(
  lectureId: string,
  updates: UpdateLectureInput
): Promise<void> {
  const firestore = requireDb();
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (updates.title !== undefined) payload.title = updates.title.trim();
  if (updates.level !== undefined) payload.level = updates.level;
  if (updates.stage !== undefined) {
    payload.stage = updates.stage === null ? '' : updates.stage;
  }
  if (updates.moduleName !== undefined) {
    payload.moduleName = updates.moduleName.trim() || 'General';
  }
  if (updates.unitId !== undefined) {
    payload.unitId = updates.unitId ? updates.unitId.trim() : null;
  }
  if (updates.puzzleIds !== undefined) payload.puzzleIds = updates.puzzleIds;
  if (updates.featuredGames !== undefined) {
    payload.featuredGames = parseFeaturedGames(updates.featuredGames);
  }
  if (updates.teacherNotes !== undefined) {
    payload.teacherNotes = updates.teacherNotes.trim();
  }
  if (updates.igsHomeworkUrl !== undefined) {
    payload.igsHomeworkUrl = updates.igsHomeworkUrl.trim();
  }
  if (updates.igsHomeworkNote !== undefined) {
    payload.igsHomeworkNote = updates.igsHomeworkNote.trim();
  }
  if (updates.order !== undefined) payload.order = updates.order;
  if (updates.published !== undefined) payload.published = updates.published;
  if (updates.isTemplate !== undefined) payload.isTemplate = updates.isTemplate;

  await updateDoc(doc(firestore, 'lectures', lectureId), payload);
}

export async function addPuzzleToLecture(
  lectureId: string,
  puzzleId: string
): Promise<void> {
  const firestore = requireDb();
  await updateDoc(doc(firestore, 'lectures', lectureId), {
    puzzleIds: arrayUnion(puzzleId),
    updatedAt: serverTimestamp(),
  });
}

/**
 * Adds multiple puzzle IDs to a Lecture in a single Firestore updateDoc write.
 */
export async function addPuzzlesBatchToLecture(
  lectureId: string,
  puzzleIds: readonly string[]
): Promise<void> {
  const clean = Array.from(
    new Set(puzzleIds.map((id) => id.trim()).filter(Boolean))
  );
  if (clean.length === 0) return;
  const firestore = requireDb();
  await updateDoc(doc(firestore, 'lectures', lectureId), {
    puzzleIds: arrayUnion(...clean),
    updatedAt: serverTimestamp(),
  });
}

export async function removePuzzleFromLecture(
  lectureId: string,
  puzzleId: string
): Promise<void> {
  const firestore = requireDb();
  await updateDoc(doc(firestore, 'lectures', lectureId), {
    puzzleIds: arrayRemove(puzzleId),
    updatedAt: serverTimestamp(),
  });
}

/**
 * Attaches a Pro or Teacher SGF pointer to a Lecture for in-class game appreciation.
 * Enforces that student games are NEVER attached to reusable Lectures.
 */
export async function addFeaturedGameToLecture(
  lecture: Pick<LectureDoc, 'id' | 'featuredGames'>,
  gameRef: LectureFeaturedGameRef
): Promise<LectureFeaturedGameRef[]> {
  if (gameRef.category !== 'pro' && gameRef.category !== 'teacher') {
    throw new Error('Only pro or teacher games can be added to a lecture.');
  }
  const clean: LectureFeaturedGameRef = {
    gameKey: gameRef.gameKey.trim(),
    category: gameRef.category,
    title: gameRef.title.trim(),
    ...(gameRef.eventName?.trim() ? { eventName: gameRef.eventName.trim() } : {}),
    ...(gameRef.result?.trim() ? { result: gameRef.result.trim() } : {}),
    ...(gameRef.fileName?.trim() ? { fileName: gameRef.fileName.trim() } : {}),
  };
  const next = [
    ...lecture.featuredGames.filter((g) => g.gameKey !== clean.gameKey),
    clean,
  ];
  await updateLecture(lecture.id, { featuredGames: next });
  return next;
}

/**
 * Attaches multiple Pro or Teacher SGF pointers to a Lecture in 1 single Firestore write.
 * Strictly ignores any non-pro / non-teacher entries and deduplicates by gameKey.
 */
export async function addFeaturedGamesBatchToLecture(
  lecture: Pick<LectureDoc, 'id' | 'featuredGames'>,
  gameRefs: readonly LectureFeaturedGameRef[]
): Promise<LectureFeaturedGameRef[]> {
  const byKey = new Map<string, LectureFeaturedGameRef>();
  for (const existing of lecture.featuredGames) {
    byKey.set(existing.gameKey, existing);
  }
  for (const g of gameRefs) {
    if (g.category !== 'pro' && g.category !== 'teacher') continue;
    const key = g.gameKey.trim();
    const title = g.title.trim();
    if (!key || !title) continue;
    byKey.set(key, {
      gameKey: key,
      category: g.category,
      title,
      ...(g.eventName?.trim() ? { eventName: g.eventName.trim() } : {}),
      ...(g.result?.trim() ? { result: g.result.trim() } : {}),
      ...(g.fileName?.trim() ? { fileName: g.fileName.trim() } : {}),
    });
  }
  const next = Array.from(byKey.values());
  await updateLecture(lecture.id, { featuredGames: next });
  return next;
}

/**
 * Removes a Pro or Teacher SGF pointer from a Lecture.
 */
export async function removeFeaturedGameFromLecture(
  lecture: Pick<LectureDoc, 'id' | 'featuredGames'>,
  gameKey: string
): Promise<LectureFeaturedGameRef[]> {
  const next = lecture.featuredGames.filter((g) => g.gameKey !== gameKey);
  await updateLecture(lecture.id, { featuredGames: next });
  return next;
}

export async function deleteLecture(lectureId: string): Promise<void> {
  const firestore = requireDb();
  await deleteDoc(doc(firestore, 'lectures', lectureId));
}

/**
 * Updates `order` (1, 2, 3...) for a sequence of lectures inside a curriculum unit.
 */
export async function reorderLectures(
  orderedLectureIds: readonly string[]
): Promise<void> {
  const firestore = requireDb();
  await Promise.all(
    orderedLectureIds.map((id, idx) =>
      updateDoc(doc(firestore, 'lectures', id), {
        order: idx + 1,
        updatedAt: serverTimestamp(),
      })
    )
  );
}

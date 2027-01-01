import type { Timestamp } from 'firebase/firestore';
import type {
  FocusBox,
  PuzzleAnswer,
  TaughtLevel,
  VariationMoveNode,
} from './puzzle';

export type UserRole = 'student' | 'teacher' | 'admin';

export type AccountStatus = 'pending' | 'active';

export type CurriculumTier = TaughtLevel;

export const TIER_LABELS: Record<CurriculumTier, string> = {
  beginner: 'Beginner (30k–16k)',
  '15k-9k': 'Intermediate (15k–9k)',
  '8k-4k': 'Advanced (8k–4k)',
  '3k-1k': 'Dan Rush (3k–1k)',
  '1d-3d': 'Low Dan (1d–3d)',
};

/**
 * Firestore document: users/{uid}
 * NOTE: Class enrollment is NOT stored here — classes/{classId}.studentIds[]
 * is the single source of truth so class transfers stay atomic.
 */
export interface UserProfile {
  uid: string;
  email: string;
  /** Public username / nickname displayed in classrooms, games, and SGFs (never email). */
  displayName: string;
  /** Legal / real name entered during registration; visible ONLY to teachers & admins for enrollment matching. */
  realName?: string;
  role: UserRole;
  status: AccountStatus;
  /** Official Go rank — editable ONLY by teachers and admins. */
  rank: string;
  privacyAcceptedAt?: Timestamp | null;
  privacyVersion?: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface ClassPreparedGameRef {
  /** For 'original_doc': originalGames/{gameKey}; for 'class_game': games/{gameId} */
  refId: string;
  source: 'original_doc' | 'class_game';
  category: 'student' | 'pro' | 'teacher';
  title: string;
  eventName?: string;
  result?: string;
  fileName?: string;
}

/**
 * Firestore document: classes/{classId}
 */
export interface ClassDoc {
  id: string;
  name: string;
  teacherId: string;
  tier: CurriculumTier;
  studentIds: string[];
  /** Lectures taught in this class; automatically populate enrolled students' Practice Workbook. */
  assignedLectureIds: string[];
  /** Lightweight SGF pointers prepped for live class review (0 SGF bytes stored; never read while class is closed). */
  preparedGames: ClassPreparedGameRef[];
  zoomLink: string;
  igsHomeworkNote: string;
  /** Optional class-specific Internet Go School homework URL. */
  igsUrl?: string;
  /** Weekly after-school play target (games/week, default 1). */
  weeklyPlayTarget?: number;
  /** Optional default 9x9 Capture Go (吃子棋) target stones for this class (1..20). */
  captureGoTarget?: number | null;
  joinCode?: string;
  /** True while teacher has started a live class session; false disconnects realtime board/poll/recap listeners to save DB quota. */
  isLive: boolean;
  archived: boolean;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface CreateClassInput {
  name: string;
  teacherId: string;
  tier: CurriculumTier;
  zoomLink?: string;
  igsHomeworkNote?: string;
  igsUrl?: string;
  weeklyPlayTarget?: number;
  captureGoTarget?: number | null;
  joinCode?: string;
}

export interface UpdateClassInput {
  name?: string;
  teacherId?: string;
  tier?: CurriculumTier;
  zoomLink?: string;
  igsHomeworkNote?: string;
  igsUrl?: string;
  weeklyPlayTarget?: number;
  captureGoTarget?: number | null;
  joinCode?: string;
  assignedLectureIds?: string[];
  preparedGames?: ClassPreparedGameRef[];
  isLive?: boolean;
  archived?: boolean;
}

export interface LessonSummaryReviewedGame {
  gameId: string;
  title: string;
  boardSize: number;
  blackName: string;
  whiteName: string;
  result?: string;
  /** Self-contained SGF snapshot so students can download/review even if original records change. */
  sgf?: string;
}

export interface LessonSummaryPuzzleSnapshot {
  id: string;
  title: string;
  boardSize: number;
  toPlay: 'B' | 'W';
  objective: string;
  stones: Array<{ x: number; y: number; color: 'B' | 'W' }>;
  /** Trees <= 6 plies store here; deeper trees store in `movesJson` (ADR-004 nested inside array+map). */
  moves?: VariationMoveNode[];
  movesJson?: string;
  /** Preserves contradicting second tree from legacy docs so ADR-012 refuses grading until resolved. */
  otherMovesJson?: string;
  rightMoves?: PuzzleAnswer[];
  wrongMoves?: PuzzleAnswer[];
  unlistedMoves?: 'wrong' | 'uncovered';
  focusBox?: FocusBox;
}

/**
 * Firestore document: classes/{classId}/lessonSummaries/{summaryId}
 * Idempotent per session (`sessionKey` -> deterministic `summaryId`) and self-contained so
 * editing or deleting the source lecture template or pool puzzles NEVER breaks student history.
 */
export interface LessonSummaryDoc {
  id: string;
  classId: string;
  sessionKey: string;
  sessionDate: string;
  title: string;
  teacherNotes: string;
  sourceLectureId?: string | null;
  moduleName?: string;
  igsHomeworkUrl?: string;
  igsHomeworkNote?: string;
  puzzleSnapshots: LessonSummaryPuzzleSnapshot[];
  reviewedGames: LessonSummaryReviewedGame[];
  publishedBy: string;
  publishedAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

import type { Timestamp } from 'firebase/firestore';
import type { BoardNode, BoardSize, GameMove, StoneColor } from '../lib/goEngine';
import type { GoRuleset } from '../lib/goScoring';

export type { GameMove } from '../lib/goEngine';
export type { GoRuleset } from '../lib/goScoring';
export type BoardControlMode = 'teacher_only' | 'selected_student' | 'unlocked';

export interface TeachingBoardDoc {
  boardSize: BoardSize;
  controlMode: BoardControlMode;
  activeStudentUid: string | null;
  rootNodeId: string;
  nodes: Record<string, BoardNode>;
  studentNodes: Record<string, BoardNode>;
  activeNodeId: string;
  sourceGameId: string | null;
  version: number;
  updatedBy: string;
  updatedAt: Timestamp | null;
}

export type GameStatus =
  | 'scheduled'
  | 'open'
  | 'active'
  | 'scoring'
  | 'finished'
  | 'cancelled';

export type GameSessionType = 'in_class' | 'after_class';

export interface TimeControlConfig {
  mainSec: number;
  byoYomiSec: number;
  byoYomiPeriods: number;
}

export interface GameClockState {
  blackMainSec: number;
  whiteMainSec: number;
  blackPeriods: number;
  whitePeriods: number;
  /** Epoch milliseconds when the active turn started (null before first move or outside active play). */
  lastMoveAtMs: number | null;
}

export interface GameScoringState {
  deadStones: string[];
  blackAgreed: boolean;
  whiteAgreed: boolean;
  /** When true, Monte Carlo estimator scores unfinished open borders automatically. */
  useEstimate: boolean;
  /** True once high-precision CPU dead-stone detection has synced for this scoring session. */
  precisionApplied?: boolean;
  /** Set when a player flags a scoring dispute for the class teacher to adjudicate. */
  disputeRequested?: boolean;
  blackTotal: number;
  whiteTotal: number;
  resultPreview: string;
}

export interface GameDoc {
  id: string;
  schemaVersion?: number;
  classId: string;
  boardSize: BoardSize;
  ruleset?: GoRuleset;
  /** Optional Capture Go (吃子棋 / Fang-Go) target: first player to capture `captureTarget` stones wins immediately. */
  captureTarget?: number | null;
  handicap: number;
  komi: number;
  timeControl?: TimeControlConfig | null;
  clock?: GameClockState | null;
  scoring?: GameScoringState | null;
  status: GameStatus;
  /** Distinguishes live in-class matches from after-class scheduled/open matches. */
  sessionType?: GameSessionType;
  /** Agreed/routine match time label (e.g. "Sat 15:00" or "2026-05-09 15:00"), editable by players or teacher. */
  scheduledTime?: string | null;
  /** True when created by a teacher as an official class pairing. */
  pairedByTeacher?: boolean;
  blackUid: string;
  blackName: string;
  whiteUid: string | null;
  whiteName: string | null;
  toPlay: StoneColor;
  moves: GameMove[];
  consecutivePasses: number;
  /** Set when one player requests to end the game early. */
  endRequestedBy?: StoneColor | null;
  /** True when the player initiated end-game while the board still had unfinished areas. */
  endRequestUnfinished?: boolean;
  /** True when the game finished via mutual early-end evaluation based on current position. */
  endedEarlyUnfinished?: boolean;
  /** Structured summary of the position-based verdict when ended by mutual confirmation. */
  judgedSummary?: {
    winner: 'B' | 'W' | 'Draw';
    margin: number;
    source: 'cloud' | 'local';
  } | null;
  result: string | null;
  sgf: string | null;
  reviewRequested: boolean;
  reviewedAt: Timestamp | null;
  version: number;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
  finishedAt: Timestamp | null;
}

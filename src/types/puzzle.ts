export type PuzzleKind = 'puzzle' | 'study';
export type PuzzleSourceCategory = 'teacher' | 'pro' | 'student';

export type TaughtLevel = 'beginner' | '15k-9k' | '8k-4k' | '3k-1k' | '1d-3d';
export type PuzzleLevel = TaughtLevel | '4d+';
export type PuzzleStage = '布局' | '中盘' | '收官';
export type DefaultPuzzleTopic = '死活' | '对杀' | '手筋' | '形状' | '方向' | '定式' | '官子' | '厚薄/攻防';
export type PuzzleTopic = DefaultPuzzleTopic | (string & {});
export type AiHighlight = '妙手' | '恶手' | '官子亏目';

export interface PuzzleTags {
  /** Primary (first) selected level for backward compatibility. */
  level?: PuzzleLevel;
  /** All selected levels (multi-select supported in Author & Problem Pool). */
  levels?: PuzzleLevel[];
  stage: PuzzleStage;
  topic: PuzzleTopic[];
  aiHighlight: AiHighlight[];
}

export interface MoveAnalysisMeta {
  gtp?: string;
  /** Winrate in percentage points (0..100) from side-to-move perspective. */
  winrate?: number;
  /** Estimated score lead in points from side-to-move perspective. */
  scoreLead?: number;
  /** Points lost relative to best move or pre-move position. */
  scoreDrop?: number;
  /** Short principal variation in GTP coordinates (e.g. ['E10', 'F10']). */
  pv?: string[];
  /** Optional label such as '实战恶手' or '普通次选（对比图）'. */
  note?: string;
}

/** Zero-based x/y point, or an explicit pass, with optional KataGo variation metadata. */
export type PuzzleAnswer =
  | ({ x: number; y: number } & MoveAnalysisMeta)
  | ({ type: 'pass' } & MoveAnalysisMeta);

export type VariationOutcome = 'right' | 'wrong' | 'unknown';

export type MoveAnnotationTag =
  // Positive / Correct group -> auto outcome: 'right'
  | 'correct'
  | 'best'
  | 'good'
  | 'good_black'
  | 'good_white'
  | 'even'
  // Negative / Wrong group -> auto outcome: 'wrong'
  | 'wrong'
  | 'bad'
  | 'dubious'
  | 'blunder';

export interface VariationMoveNode {
  color: 'B' | 'W';
  x?: number;
  y?: number;
  pass?: boolean;
  outcome?: VariationOutcome;
  /** MultiGo-style grouped semantic annotation; automatically maps to right/wrong outcome. */
  annotation?: MoveAnnotationTag;
  /** Optional teacher/AI note for this move or branch outcome. */
  comment?: string;
  /** Optional Black winrate in 0..100 (unambiguous across alternating plies). */
  blackWinrate?: number;
  /** Optional Black score lead in points (positive = Black ahead). */
  blackScoreLead?: number;
  /** Origin of this variation node ('teacher' manual entry or 'ai' Colab KataGo expansion). */
  source?: 'teacher' | 'ai';
  children: VariationMoveNode[];
}

export interface FocusBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface CandidateSource {
  sourceGame: string;
  /** One-based number of the move to find; stones represent the pre-move position. */
  moveNumber: number;
  /** Percentage points (not fractions in 0..1). */
  winrateDrop: number;
  /** Percentage points (not fractions in 0..1). */
  topGap: number;
  /** Points lost; negative/noisy estimates do not trigger the loss highlight. */
  scoreLoss: number;
}

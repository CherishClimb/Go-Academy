import type {
  CandidateSource,
  FocusBox,
  PuzzleAnswer,
  PuzzleKind,
  PuzzleSourceCategory,
  PuzzleTags,
  TaughtLevel,
  VariationMoveNode,
} from './puzzle';

export type MatrixIndex = 1 | 2 | 3 | 4 | 5;

export type CurriculumLevel = TaughtLevel;

export type CurriculumPillar = 'opening' | 'middle' | 'endgame' | 'tsumego' | 'semeai';

export interface CurriculumUnit {
  id: string;
  row: MatrixIndex;
  col: MatrixIndex;
  title: string;
  levelTag: CurriculumLevel;
  summary: string;
  objectives: string[];
  /** Reserved pack ID within my-originals; null until a pack is assigned. */
  packId: string | null;
  puzzleIds: string[];
  status: 'draft' | 'ready';
}

export interface CurriculumData {
  schemaVersion: 1;
  rows: { row: MatrixIndex; levelTag: CurriculumLevel; label: string }[];
  columns: { col: MatrixIndex; pillar: CurriculumPillar; label: string }[];
  units: CurriculumUnit[];
}

export type StoneColor = 'B' | 'W';
export type MistakeCategory = 'local_fight' | 'direction' | 'life_death' | 'endgame';

/** Unsolved original position for drafts.json and external solver processing. */
export interface AuthorDraftPuzzle extends Partial<PuzzleTags>, Partial<CandidateSource> {
  id: string;
  title: string;
  /** Integer from 2 to 19, inclusive. */
  boardSize: number;
  toPlay: StoneColor;
  objective: string;
  /** Zero-based coordinates; x increases rightward and y downward. */
  stones: { x: number; y: number; color: StoneColor }[];
  rightMoves?: PuzzleAnswer[];
  wrongMoves?: PuzzleAnswer[];
  /** 'puzzle' (default: practice/recap) vs 'study' (deep joseki/lecture study). */
  kind?: PuzzleKind;
  /** Origin game category: Teacher's own games, Pro games, or Student games. */
  sourceCategory?: PuzzleSourceCategory;
  /** Player name tags (especially for Pro Games, e.g. ['Lee Sedol', 'AlphaGo']). */
  playerTags?: string[];
  /** Optional tournament or match name (e.g. '45th Kisei Title Match'). */
  gameEvent?: string;
  /** Optional game date or year (e.g. '2016-03-13'). */
  gameDate?: string;
  /** Explicit 5x5 Curriculum Matrix unit IDs (e.g. ['intermediate-middle']) for rapid lecture assembly. */
  curriculumUnitIds?: string[];
  /** Optional branching variation tree (teacher-authored or Colab KataGo expanded). */
  moves?: VariationMoveNode[];
  /** Optional teacher-selected local bounding box restricting KataGo allowMoves. */
  focusBox?: FocusBox;
  /** Pre-move score lead in points from side-to-move perspective. */
  scoreLead?: number;
  /** Compact quantized KataGo ownership grid ('0'..'8', row-major) for pro/teacher thickness heatmap. */
  ownershipMap?: string;
  /** Auto-classified mistake category from Pass 2 geometry & winrate swing. */
  mistakeType?: MistakeCategory;
  /** Auto-generated concise data summary from KataGo miner. */
  aiSummary?: string;
  /** Natural-language teaching explanation for students. */
  explanation?: string;
  status?: 'draft' | 'ready';
}

export interface CandidatePuzzle extends Omit<AuthorDraftPuzzle, keyof PuzzleTags | keyof CandidateSource>, PuzzleTags, CandidateSource {
  rightMoves: PuzzleAnswer[];
  wrongMoves: PuzzleAnswer[];
  status: 'draft';
}

export interface PuzzlePack<T extends AuthorDraftPuzzle = AuthorDraftPuzzle> {
  schemaVersion: 1;
  licenseScope: 'proprietary';
  commercialUse: true;
  puzzles: T[];
}

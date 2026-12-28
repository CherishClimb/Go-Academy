import { getPuzzleLevels } from './puzzleTags.ts';
import type {
  AuthorDraftPuzzle,
  CurriculumLevel,
  CurriculumPillar,
} from '../types/curriculum.ts';
import type { PuzzleLevel, PuzzleStage, PuzzleTopic } from '../types/puzzle.ts';

export interface CurriculumUnitMeta {
  id: string;
  levelTag: CurriculumLevel;
  pillar: CurriculumPillar;
  titleZh: string;
  titleEn: string;
  titleDe: string;
}

export const CURRICULUM_PILLARS: readonly CurriculumPillar[] = [
  'opening',
  'middle',
  'endgame',
  'tsumego',
  'semeai',
] as const;

export const PILLAR_LABELS: Record<
  CurriculumPillar,
  { zh: string; en: string; de: string }
> = {
  opening: { zh: '布局', en: 'Opening', de: 'Eröffnung' },
  middle: { zh: '中盘', en: 'Middle Game', de: 'Mittelspiel' },
  endgame: { zh: '官子', en: 'Endgame', de: 'Endspiel' },
  tsumego: { zh: '死活', en: 'Life & Death', de: 'Leben & Tod' },
  semeai: { zh: '对杀', en: 'Capturing Races', de: 'Freiheitskampf' },
};

/**
 * Canonical 5×5 Curriculum Matrix units (mirrors public/curriculum/curriculum.json).
 * Enables instant tag <-> curriculum unit lookup with zero async fetches.
 */
export const CURRICULUM_UNITS_CATALOG: readonly CurriculumUnitMeta[] = [
  // Row 1: beginner (30k-16k)
  {
    id: 'beginner-opening',
    levelTag: 'beginner',
    pillar: 'opening',
    titleZh: '从角到边的布局起步',
    titleEn: 'Corners to Sides Opening',
    titleDe: 'Ecken zu Seiten (Eröffnung)',
  },
  {
    id: 'beginner-middle',
    levelTag: 'beginner',
    pillar: 'middle',
    titleZh: '连接与切断',
    titleEn: 'Connection & Cutting',
    titleDe: 'Verbinden & Schneiden',
  },
  {
    id: 'beginner-endgame',
    levelTag: 'beginner',
    pillar: 'endgame',
    titleZh: '收官与数地入门',
    titleEn: 'Endgame & Territory Basics',
    titleDe: 'Endspiel & Gebiet',
  },
  {
    id: 'beginner-tsumego',
    levelTag: 'beginner',
    pillar: 'tsumego',
    titleZh: '气、眼与两眼活棋',
    titleEn: 'Liberties & Two Eyes',
    titleDe: 'Freiheiten & Zwei Augen',
  },
  {
    id: 'beginner-semeai',
    levelTag: 'beginner',
    pillar: 'semeai',
    titleZh: '比气与紧气',
    titleEn: 'Counting & Filling Liberties',
    titleDe: 'Freiheiten zählen',
  },
  // Row 2: 15k-9k
  {
    id: 'elementary-opening',
    levelTag: '15k-9k',
    pillar: 'opening',
    titleZh: '守角、挂角与拆边',
    titleEn: 'Enclosures, Approaches & Extensions',
    titleDe: 'Eckschutz, Annäherung & Ausdehnung',
  },
  {
    id: 'elementary-middle',
    levelTag: '15k-9k',
    pillar: 'middle',
    titleZh: '棋形与基础手筋',
    titleEn: 'Good Shape & Basic Tesuji',
    titleDe: 'Gute Form & Basis-Tesuji',
  },
  {
    id: 'elementary-endgame',
    levelTag: '15k-9k',
    pillar: 'endgame',
    titleZh: '先手与后手官子',
    titleEn: 'Sente & Gote Endgame',
    titleDe: 'Sente- & Gote-Endspiel',
  },
  {
    id: 'elementary-tsumego',
    levelTag: '15k-9k',
    pillar: 'tsumego',
    titleZh: '基本死活与急所',
    titleEn: 'Basic Life & Death Vital Points',
    titleDe: 'Basis-Tsumego & vitale Punkte',
  },
  {
    id: 'elementary-semeai',
    levelTag: '15k-9k',
    pillar: 'semeai',
    titleZh: '公气与外气',
    titleEn: 'Shared & Outside Liberties',
    titleDe: 'Gemeinsame & äußere Freiheiten',
  },
  // Row 3: 8k-4k
  {
    id: 'intermediate-opening',
    levelTag: '8k-4k',
    pillar: 'opening',
    titleZh: '定式选择与全局方向',
    titleEn: 'Joseki Choice & Whole-Board Direction',
    titleDe: 'Joseki-Wahl & Spielrichtung',
  },
  {
    id: 'intermediate-middle',
    levelTag: '8k-4k',
    pillar: 'middle',
    titleZh: '弱棋攻防与腾挪',
    titleEn: 'Weak Groups, Attack & Sabaki',
    titleDe: 'Schwache Gruppen, Angriff & Sabaki',
  },
  {
    id: 'intermediate-endgame',
    levelTag: '8k-4k',
    pillar: 'endgame',
    titleZh: '官子价值与逆收',
    titleEn: 'Endgame Value & Reverse Sente',
    titleDe: 'Endspielwerte & Gegensente',
  },
  {
    id: 'intermediate-tsumego',
    levelTag: '8k-4k',
    pillar: 'tsumego',
    titleZh: '扩大眼位与缩小眼位',
    titleEn: 'Expanding & Reducing Eye Space',
    titleDe: 'Augenraum vergrößern/verkleinern',
  },
  {
    id: 'intermediate-semeai',
    levelTag: '8k-4k',
    pillar: 'semeai',
    titleZh: '有眼对杀与延气',
    titleEn: 'Big Eye Semeai & Liberty Extension',
    titleDe: 'Auge-vs-Kein-Auge & Freiheitsverlängerung',
  },
  // Row 4: 3k-1k
  {
    id: 'advanced-opening',
    levelTag: '3k-1k',
    pillar: 'opening',
    titleZh: '布局效率与打入时机',
    titleEn: 'Opening Efficiency & Invasion Timing',
    titleDe: 'Eröffnungseffizienz & Invasionen',
  },
  {
    id: 'advanced-middle',
    levelTag: '3k-1k',
    pillar: 'middle',
    titleZh: '弃子与转换',
    titleEn: 'Sacrifice & Trades',
    titleDe: 'Opfer & Tausch',
  },
  {
    id: 'advanced-endgame',
    levelTag: '3k-1k',
    pillar: 'endgame',
    titleZh: '复合官子与收束次序',
    titleEn: 'Compound Endgame & Sequencing',
    titleDe: 'Zusammengesetztes Endspiel',
  },
  {
    id: 'advanced-tsumego',
    levelTag: '3k-1k',
    pillar: 'tsumego',
    titleZh: '劫活与顽强抵抗',
    titleEn: 'Ko Life & Stubborn Resistance',
    titleDe: 'Ko-Leben & Widerstand',
  },
  {
    id: 'advanced-semeai',
    levelTag: '3k-1k',
    pillar: 'semeai',
    titleZh: '接不归与对杀手筋',
    titleEn: 'Shortage of Liberties & Semeai Tesuji',
    titleDe: 'Freiheitsmangel & Semeai-Tesuji',
  },
  // Row 5: 1d-3d
  {
    id: 'dan-opening',
    levelTag: '1d-3d',
    pillar: 'opening',
    titleZh: '全局构思与布局评估',
    titleEn: 'Whole-Board Strategy & Opening Eval',
    titleDe: 'Ganzbrett-Strategie & Eröffnung',
  },
  {
    id: 'dan-middle',
    levelTag: '1d-3d',
    pillar: 'middle',
    titleZh: '形势判断与攻防决策',
    titleEn: 'Positional Judgment & Attack/Defense',
    titleDe: 'Stellungsbewertung & Angriff/Verteidigung',
  },
  {
    id: 'dan-endgame',
    levelTag: '1d-3d',
    pillar: 'endgame',
    titleZh: '精细官子与劫材管理',
    titleEn: 'Fine Endgame & Ko Threat Management',
    titleDe: 'Feines Endspiel & Ko-Drohungen',
  },
  {
    id: 'dan-tsumego',
    levelTag: '1d-3d',
    pillar: 'tsumego',
    titleZh: '复杂死活与变化验证',
    titleEn: 'Complex Life & Death Verification',
    titleDe: 'Komplexes Leben & Tod',
  },
  {
    id: 'dan-semeai',
    levelTag: '1d-3d',
    pillar: 'semeai',
    titleZh: '复杂对杀与全局取舍',
    titleEn: 'Complex Semeai & Whole-Board Trades',
    titleDe: 'Komplexer Freiheitskampf',
  },
] as const;

export const CURRICULUM_UNIT_BY_ID: ReadonlyMap<string, CurriculumUnitMeta> =
  new Map(CURRICULUM_UNITS_CATALOG.map((u) => [u.id, u]));

export function getCurriculumUnitTitle(
  unit: CurriculumUnitMeta,
  lang: 'zh' | 'en' | 'de'
): string {
  if (lang === 'en') return unit.titleEn;
  if (lang === 'de') return unit.titleDe;
  return unit.titleZh;
}

/**
 * Infers which 5×5 curriculum pillars fit a puzzle from its stage and topic tags.
 */
export function inferPillarsFromTags(
  stage: PuzzleStage | undefined,
  topics: readonly PuzzleTopic[] | undefined
): CurriculumPillar[] {
  const pillars = new Set<CurriculumPillar>();
  const topicList = topics ?? [];

  for (const top of topicList) {
    if (top === '死活') pillars.add('tsumego');
    else if (top === '对杀') pillars.add('semeai');
    else if (top === '官子') pillars.add('endgame');
    else if (top === '定式' || top === '方向') pillars.add('opening');
    else if (top === '手筋' || top === '形状' || top === '厚薄/攻防') {
      pillars.add('middle');
    }
  }

  if (pillars.size === 0 || stage) {
    if (stage === '布局') pillars.add('opening');
    else if (stage === '收官') pillars.add('endgame');
    else if (stage === '中盘' && pillars.size === 0) pillars.add('middle');
  }

  return CURRICULUM_PILLARS.filter((p) => pillars.has(p));
}

/**
 * Suggests matching 5×5 Curriculum Matrix units for a given set of levels, stage, and topics.
 */
export function suggestCurriculumUnits(
  levels: readonly PuzzleLevel[],
  stage: PuzzleStage | undefined,
  topics: readonly PuzzleTopic[] | undefined
): CurriculumUnitMeta[] {
  const levelSet = new Set<string>(levels);
  const pillars = new Set(inferPillarsFromTags(stage, topics));
  if (levelSet.size === 0 || pillars.size === 0) return [];
  return CURRICULUM_UNITS_CATALOG.filter(
    (u) => levelSet.has(u.levelTag) && pillars.has(u.pillar)
  );
}

/**
 * Checks whether a puzzle belongs to a 5×5 curriculum unit:
 * - Primary: explicit `puzzle.curriculumUnitIds` match.
 * - Backward-compatible fallback (for older puzzles without `curriculumUnitIds`):
 *   matches if `levels` contains `unit.levelTag` AND inferred pillars contain `unit.pillar`.
 */
export function puzzleMatchesCurriculumUnit(
  puzzle: Pick<
    AuthorDraftPuzzle,
    'level' | 'levels' | 'stage' | 'topic' | 'curriculumUnitIds'
  >,
  unitId: string
): boolean {
  if (
    Array.isArray(puzzle.curriculumUnitIds) &&
    puzzle.curriculumUnitIds.length > 0
  ) {
    return puzzle.curriculumUnitIds.includes(unitId);
  }
  const unit = CURRICULUM_UNIT_BY_ID.get(unitId);
  if (!unit) return false;
  const levels = getPuzzleLevels(puzzle);
  if (!levels.includes(unit.levelTag)) return false;
  const pillars = inferPillarsFromTags(puzzle.stage, puzzle.topic);
  return pillars.includes(unit.pillar);
}

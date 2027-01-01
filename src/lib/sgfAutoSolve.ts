import {
  applyMove,
  createPosition,
  getNodePosition,
  opposite,
  type BoardSize,
  type GameMove,
  type StoneColor,
} from './goEngine.ts';
import { parseSgf } from './sgf.ts';
import { exportPuzzleToSgf, nodeToGameMove, outcomeOfSgfNode } from './variationTree.ts';
import { normalizeVariationTree } from './packExport.ts';
import { normalizeLegacyLevel } from './puzzleTags.ts';
import {
  highestIndex,
  indexInBook,
  parseProblemId,
  resolveProblemId,
  slugifyCollectionId,
  toPoolProblemId,
  type AssignedProblemId,
} from './problemIdentity.ts';
import {
  answersFromTree,
  candidatesFromTree,
  hasRightAnswer,
  treeFromCandidates,
  withDrops,
} from './solvedTree.ts';
import type { AuthorDraftPuzzle } from '../types/curriculum.ts';
import type { GoRuleset } from './goScoring.ts';
import type {
  FocusBox,
  MoveAnnotationTag,
  PuzzleLevel,
  PuzzleStage,
  PuzzleTopic,
  VariationMoveNode,
  VariationOutcome,
} from '../types/puzzle.ts';
import type {
  LivePositionBestMove,
  LivePositionCheckResult,
} from '../services/positionCheckService.ts';

export { slugifyCollectionId } from './problemIdentity.ts';

export type UnlistedMoves = 'wrong' | 'uncovered';

export type CollectionLicenseScope =
  | 'public_domain_classical'
  | 'external_non_original';

export interface CollectionMetaInput {
  id: string;
  title: string;
  author: string;
  description: string;
  licenseScope: CollectionLicenseScope;
}

export interface TsumegoCollectionProblemEntry {
  /** 1-based place in the complete book (never renumbered when problems are filtered out). */
  index: number;
  id: string;
  fileName?: string;
  title: string;
  boardSize: BoardSize;
  toPlay: StoneColor;
  objective: string;
  stones: Array<{ x: number; y: number; color: StoneColor }>;
  focusBox?: FocusBox;
  levels: PuzzleLevel[];
  stage: PuzzleStage;
  topics: PuzzleTopic[];
  /** 'solved' = at least one first move is confirmed as right. */
  status: 'pending' | 'solved';
  /** True once manually reviewed & locked by a teacher/admin (skipped by batch AI re-runs). */
  humanVerified?: boolean;
  /** Unified interactive variation tree: contains BOTH right moves (with dual defenses) AND wrong moves (with deep refutations & comments). */
  moves: VariationMoveNode[];
  /** What a move missing from the tree means; absent = the exporter never said. */
  unlistedMoves?: UnlistedMoves;
  ruleset?: GoRuleset;
  komi?: number;
  /** Preserved in progress exports so teachers can keep comparing original book answers after resume. */
  originalBranches?: OriginalSgfBranch[];
  /** Only included in progress/resume exports (omitted from lean Fun with Tsumego published JSON to save ~75% space). */
  engine?: {
    mode: 'cpu' | 'gpu';
    visits: number;
    elapsedMs: number;
    blackWinrate: number;
    blackScoreLead: number;
    effectiveKomi?: number;
  };
  candidates?: AutoSolvedCandidate[];
}

export type FunWithTsumegoDifficulty = 'easy' | 'intermediate' | 'hard';

export interface FunWithTsumegoMoveNode {
  color: StoneColor;
  x: number;
  y: number;
  pass?: boolean;
  comment?: string;
  outcome?: VariationOutcome;
  annotation?: MoveAnnotationTag;
  source?: 'teacher';
  children: FunWithTsumegoMoveNode[];
}

/** Our own details, which Fun with Tsumego ignores but which make re-imports lossless. */
export interface AcademyPuzzleDetails {
  collectionId: string;
  collectionTitle: string;
  collectionAuthor?: string;
  collectionIndex: number;
  licenseScope: CollectionLicenseScope;
  levels: PuzzleLevel[];
  stage: PuzzleStage;
  topics: PuzzleTopic[];
  focusBox?: FocusBox;
  ruleset?: GoRuleset;
  komi?: number;
  humanVerified?: boolean;
}

/**
 * Exact canonical puzzle schema accepted by Fun with Tsumego (`PackImporterModal` / `parsePuzzleArray` / `validatePuzzleSemantics`).
 * Uses compact `[x, y]` stone tuples and stripped move nodes (~5x smaller than wrapped Academy progress JSON).
 */
export interface FunWithTsumegoPuzzle {
  id: string;
  difficulty: FunWithTsumegoDifficulty;
  title: string;
  source: string;
  boardSize: number;
  playerToMove: StoneColor;
  comment: string;
  blackStones: [number, number][];
  whiteStones: [number, number][];
  moves: FunWithTsumegoMoveNode[];
  aiRank?: string;
  unlistedMoves?: UnlistedMoves;
  academy?: AcademyPuzzleDetails;
}

export interface TsumegoCollectionExport {
  schemaVersion: 1;
  format: 'fun-with-tsumego-collection';
  isOriginal: false;
  licenseScope: CollectionLicenseScope;
  collection: {
    id: string;
    title: string;
    author: string;
    description: string;
    exportedAt: string;
    totalProblems: number;
    solvedCount: number;
    /** Progress files only: the highest number ever given out, even if that problem is gone. */
    lastIndex?: number;
  };
  problems: TsumegoCollectionProblemEntry[];
}

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

/** Natural numeric filename ordering so `2.sgf` precedes `10.sgf` and `001.sgf` precedes `010.sgf`. */
export function compareSgfFileNames(a: string, b: string): number {
  return naturalCollator.compare(a, b);
}

/** Reads 一 … 九十九; null for anything else. */
function parseChineseNumber(text: string): number | null {
  const digit = (ch: string) => (ch === '两' ? 2 : '一二三四五六七八九'.indexOf(ch) + 1);
  const m = /^([一二两三四五六七八九])?(十)?([一二三四五六七八九])?$/.exec(text);
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[2]) return m[3] ? null : digit(m[1]);
  return (m[1] ? digit(m[1]) : 1) * 10 + (m[3] ? digit(m[3]) : 0);
}

/**
 * Extracts a normalized volume/chapter label from a problem title or file path
 * (e.g. "volume 1, problem 1" -> "volume 1", "vol3/012.sgf" -> "volume 3", "第2卷 第5题" -> "第2卷").
 * Returns null if no volume marker is present.
 */
export function extractVolumeKey(title: string, fileName = ''): string | null {
  const sources = [title.trim(), fileName.trim()].filter(Boolean);
  for (const src of sources) {
    const m = src.match(
      /(?:^|[\s/\\_-])(?:volume|vol\.?|part|chapter|book)\s*0*(\d+)|第\s*(\d+|[一二两三四五六七八九十]+)\s*(卷|册|章|部)/i
    );
    if (m) {
      if (m[1]) return `volume ${Number.parseInt(m[1], 10)}`;
      const n = /^\d+$/.test(m[2]) ? Number.parseInt(m[2], 10) : parseChineseNumber(m[2]);
      if (n) return `第${n}${m[3]}`;
    }
    // Also match chapter-numbered classical books like "problem 1-1, white to play" (Gokyo Shumyo 7 chapters)
    const ch = src.match(/(?:^|[\s/\\_-])problem\s*0*(\d+)\s*-\s*\d+/i);
    if (ch) {
      return `chapter ${Number.parseInt(ch[1], 10)}`;
    }
    // Also match Chinese classical 上卷/中卷/下卷 (e.g. 官子谱上卷第1题)
    const cnVol = src.match(/([上中下]卷)/);
    if (cnVol) {
      return cnVol[1];
    }
  }
  return null;
}

/**
 * Suggests realistic progressive levels across N ordered volumes/chapters.
 * Classical Go books (官子谱, 玄玄棋经, 碁经众妙, 发阳论, etc.) never start at 30k-16k beginner!
 */
export function suggestLevelsForVolumes(
  volumeKeys: readonly string[],
  bookTitle = ''
): Record<string, PuzzleLevel> {
  const cnVolOrder: Record<string, number> = { 上卷: 1, 中卷: 2, 下卷: 3 };
  const sorted = [...volumeKeys].sort((a, b) => {
    const ca = cnVolOrder[a];
    const cb = cnVolOrder[b];
    if (ca !== undefined && cb !== undefined) return ca - cb;
    return compareSgfFileNames(a, b);
  });
  const titleLower = bookTitle.toLowerCase();
  const isAdvancedClassical =
    /官子谱|玄玄棋经|发阳论|天龙图|棋经众妙|碁经众妙|死活辞典|guanzipu|xuanxuan|hatsuron|gokyo/.test(
      titleLower
    );
  const isCnThreeVols =
    sorted.length === 3 && sorted.every((k) => /^[上中下]卷$/.test(k));

  let scale: PuzzleLevel[];
  if (isCnThreeVols) {
    // Classical 上/中/下卷 books (e.g. 官子谱) are high-kyu to dan level, never 30k beginner!
    scale = isAdvancedClassical
      ? ['1d-3d', '1d-3d', '4d+']
      : ['3k-1k', '1d-3d', '4d+'];
  } else if (sorted.length === 6) {
    // e.g. Lee Chang-ho Vol 1..6
    scale = ['15k-9k', '8k-4k', '8k-4k', '3k-1k', '1d-3d', '4d+'];
  } else if (isAdvancedClassical) {
    scale = ['8k-4k', '3k-1k', '1d-3d', '4d+'];
  } else {
    scale = ['15k-9k', '8k-4k', '3k-1k', '1d-3d', '4d+'];
  }

  const out: Record<string, PuzzleLevel> = {};
  sorted.forEach((key, idx) => {
    if (sorted.length === scale.length) {
      out[key] = scale[idx];
    } else {
      const ratio = sorted.length <= 1 ? 0 : idx / (sorted.length - 1);
      const bucket = Math.min(
        scale.length - 1,
        Math.round(ratio * (scale.length - 1))
      );
      out[key] = scale[bucket];
    }
  });
  return out;
}

const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

export function parseGtpPoint(
  gtp: string,
  boardSize: number
): { x: number; y: number } | null {
  const clean = gtp.trim().toUpperCase();
  if (!clean || clean === 'PASS' || clean.length < 2) return null;
  const x = GTP_COLS.indexOf(clean[0]);
  const row = Number.parseInt(clean.slice(1), 10);
  if (
    x < 0 ||
    x >= boardSize ||
    !Number.isInteger(row) ||
    row < 1 ||
    row > boardSize
  ) {
    return null;
  }
  return { x, y: boardSize - row };
}

export interface OriginalSgfBranch {
  label: string;
  firstGtp: string;
  /** Missing when the line starts with a pass. */
  firstX?: number;
  firstY?: number;
  /** Stones only: a line stops at its first pass, which is then the last entry of `pv`. */
  moves: Array<{ x: number; y: number; color: StoneColor }>;
  pv: string[];
  comment: string;
  /** What the file says about the whole line: 'right' | 'wrong' | 'unknown'. */
  hintOutcome: VariationOutcome;
  /** What it says about the first move alone, where it says so separately (our own exports). */
  firstOutcome?: VariationOutcome;
  /**
   * True when the file names no answer and the line is taken for it only because it comes first,
   * as in most printed books. Missing in data saved by earlier versions.
   */
  assumed?: boolean;
}

export interface ParsedSgfSolveItem {
  id: string;
  fileName: string;
  title: string;
  boardSize: BoardSize;
  stones: Array<{ x: number; y: number; color: StoneColor }>;
  toPlay: StoneColor;
  /** Set when the file contradicts itself about who moves first, so a teacher can check. */
  turnConflict?: { stated: StoneColor; firstMove: StoneColor };
  /** Only when the file states them. */
  ruleset?: GoRuleset;
  komi?: number;
  /** Flaws that were repaired while reading the file. */
  warnings?: string[];
  comment: string;
  hasExistingBranches: boolean;
  existingMoveCount: number;
  /** Original answer branches found inside the uploaded SGF (for side-by-side comparison vs KataGo). */
  originalBranches?: OriginalSgfBranch[];
  rawSgf: string;
}

export interface AutoSolvedCandidate {
  id: string;
  gtp: string;
  x: number;
  y: number;
  /** Engine figures from the mover's side. Absent for lines nobody measured. */
  winrate?: number;
  scoreLead?: number;
  winrateDrop?: number;
  scoreDrop?: number;
  visits?: number;
  /** KataGo neural-net raw policy prior (0..1) — primary signal for intuitive vs blind-spot difficulty. */
  prior?: number;
  /** `unknown` = not checked well enough to call it right or wrong. */
  outcome: VariationOutcome;
  annotation?: MoveAnnotationTag;
  pv: string[];
  /** Validated legal moves (x, y, color) starting from the candidate move. */
  moves: Array<{ x: number; y: number; color: StoneColor }>;
  /** Additional validated opponent-defense branches (e.g. White's 2nd toughest resistance after Black 1). */
  extraPvs?: string[][];
  extraMoves?: Array<Array<{ x: number; y: number; color: StoneColor }>>;
  /** True when KataGo ran a dedicated follow-up search to deeply refute this wrong move. */
  deepRefuted?: boolean;
}

function cleanFileTitle(fileName: string): string {
  const base = fileName.replace(/^.*[/\\]/, '').replace(/\.sgf$/i, '').trim();
  return base.replace(/[_-]+/g, ' ').trim() || 'Untitled SGF';
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : 'Invalid SGF');

export interface ParsedSgfCollectionResult {
  collectionTitle?: string;
  collectionDescription?: string;
  items: ParsedSgfSolveItem[];
  /** 1-based place of each entry of `items` inside this file, counting unreadable problems. */
  ordinals: number[];
  /** How many problems the file contains, readable or not. */
  problemCount: number;
  /** Problems that could not be read. */
  failedChildren: Array<{ index: number; reason: string }>;
}

/**
 * Splits a string containing one or more parenthesized SGF blocks `(...)` while
 * accurately skipping brackets `[...]` and backslash escapes `\]` / `\\`.
 */
function splitBalancedSgfBlocks(src: string): string[] {
  const blocks: string[] = [];
  let i = 0;
  const len = src.length;
  while (i < len) {
    while (i < len && src[i] !== '(') i += 1;
    if (i >= len) break;
    const start = i;
    let depth = 0;
    let inBracket = false;
    while (i < len) {
      const ch = src[i];
      if (inBracket) {
        if (ch === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === ']') inBracket = false;
      } else {
        if (ch === '[') inBracket = true;
        else if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            blocks.push(src.slice(start, i + 1));
            i += 1;
            break;
          }
        }
      }
      i += 1;
    }
  }
  return blocks;
}

/**
 * Extracts the root header section (before the first nested `(` variation) and all direct
 * child variation blocks `(...)` of a single SGF game tree without hitting `parseSgf`'s 2000-node cap.
 */
function splitRootAndChildBlocks(gameBlock: string): {
  rootHeader: string;
  childBlocks: string[];
} {
  const trimmed = gameBlock.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) {
    return { rootHeader: trimmed, childBlocks: [] };
  }
  const inner = trimmed.slice(1, -1);
  let i = 0;
  const len = inner.length;
  let inBracket = false;
  let firstChildIdx = -1;
  while (i < len) {
    const ch = inner[i];
    if (inBracket) {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === ']') inBracket = false;
    } else {
      if (ch === '[') inBracket = true;
      else if (ch === '(') {
        firstChildIdx = i;
        break;
      }
    }
    i += 1;
  }
  if (firstChildIdx < 0) {
    return { rootHeader: inner, childBlocks: [] };
  }
  return {
    rootHeader: inner.slice(0, firstChildIdx),
    childBlocks: splitBalancedSgfBlocks(inner.slice(firstChildIdx)),
  };
}

function extractSgfPropSingle(nodeHeader: string, prop: string): string {
  const re = new RegExp(`(?:^|[;\\s\\]])` + prop + `\\[((?:\\\\.|[^\\]])*)\\]`);
  const m = nodeHeader.match(re);
  return m?.[1]?.replace(/\\(.)/g, '$1').trim() ?? '';
}

function hasSetupStonesInHeader(block: string): boolean {
  return /(?:^|[;\s\]])(?:AB|AW)\[/.test(block);
}

/**
 * Parses ANY SGF upload format into a list of individual solvable problems:
 * 1) Tasuki-style single-file book tree: empty root + N child problem branches `(;C[vol 1, p 1]PL[B]AB[...]AW[...])`
 *    (supports 727+ or 3,000+ problems in one file with zero 2000-node limit errors!)
 * 2) Multi-game concatenated SGF collection: `(;FF[4]...)(;FF[4]...)...`
 * 3) Standard single-problem SGF file.
 */
export function parseSgfCollectionText(
  fileName: string,
  sgfText: string,
  idPrefix = 'autosolve'
): ParsedSgfCollectionResult {
  const cleaned = sgfText.replace(/^\uFEFF/, '').trim();
  const topBlocks = splitBalancedSgfBlocks(cleaned);
  if (topBlocks.length === 0) {
    throw new Error('No valid SGF game tree found in file.');
  }

  // Case 1: Multi-game concatenated SGF file `(;...)(;...)...`
  if (topBlocks.length > 1) {
    const out: ParsedSgfCollectionResult = {
      collectionTitle: cleanFileTitle(fileName),
      items: [],
      ordinals: [],
      problemCount: 0,
      failedChildren: [],
    };
    for (let i = 0; i < topBlocks.length; i += 1) {
      const offset = out.problemCount;
      try {
        const sub = parseSgfCollectionText(
          `${cleanFileTitle(fileName)}_${String(i + 1).padStart(3, '0')}.sgf`,
          topBlocks[i],
          `${idPrefix}-${i + 1}`
        );
        out.items.push(...sub.items);
        out.ordinals.push(...sub.ordinals.map((n) => offset + n));
        out.failedChildren.push(
          ...sub.failedChildren.map((f) => ({ ...f, index: offset + f.index }))
        );
        out.problemCount += sub.problemCount;
      } catch (err: unknown) {
        out.problemCount += 1;
        out.failedChildren.push({ index: offset + 1, reason: errorText(err) });
      }
    }
    if (out.items.length === 0) {
      throw new Error(out.failedChildren[0]?.reason ?? 'No problems found in file.');
    }
    return out;
  }

  // Case 2: Tasuki-style Book Tree — empty root + >= 2 child variations that each define AB/AW setup stones
  const singleBlock = topBlocks[0];
  const { rootHeader, childBlocks } = splitRootAndChildBlocks(singleBlock);
  const rootHasStones = hasSetupStonesInHeader(rootHeader);

  if (
    !rootHasStones &&
    childBlocks.length >= 2 &&
    childBlocks.slice(0, Math.min(5, childBlocks.length)).some((b) => hasSetupStonesInHeader(b))
  ) {
    const szRaw = extractSgfPropSingle(rootHeader, 'SZ');
    const boardSize: BoardSize =
      szRaw === '9' ? 9 : szRaw === '13' ? 13 : 19;
    const rootPlRaw = extractSgfPropSingle(rootHeader, 'PL');
    const defaultPl: StoneColor = rootPlRaw === 'W' ? 'W' : 'B';
    const rootComment = extractSgfPropSingle(rootHeader, 'C');
    const rootLines = rootComment
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const collectionTitle =
      rootLines[0] || extractSgfPropSingle(rootHeader, 'GN') || cleanFileTitle(fileName);
    const collectionDescription = rootLines.slice(1).join(' ').slice(0, 240);

    const items: ParsedSgfSolveItem[] = [];
    const ordinals: number[] = [];
    const failedChildren: ParsedSgfCollectionResult['failedChildren'] = [];
    for (let idx = 0; idx < childBlocks.length; idx += 1) {
      const child = childBlocks[idx].trim();
      // Inject FF[4]GM[1]CA[UTF-8]SZ[..] into each standalone child problem so parseSgf parses it cleanly
      const childInner = child.slice(1, -1).trim();
      if (!childInner.startsWith(';')) {
        failedChildren.push({ index: idx + 1, reason: 'Not a valid SGF variation.' });
        continue;
      }
      const hasSz = /(?:^|[;\s\]])SZ\[/.test(childInner);
      const hasPl = /(?:^|[;\s\]])PL\[/.test(childInner);
      const prefixProps =
        `FF[4]GM[1]CA[UTF-8]` +
        (hasSz ? '' : `SZ[${boardSize}]`) +
        (hasPl || !rootPlRaw ? '' : `PL[${defaultPl}]`);
      const normalizedChildSgf = `(;${prefixProps}${childInner.slice(1)})`;

      try {
        const parsedItem = parseUnansweredSgfItem(
          `${cleanFileTitle(fileName)}_${String(idx + 1).padStart(3, '0')}.sgf`,
          normalizedChildSgf,
          `${idPrefix}-${idx + 1}`
        );
        // Use child's C[...] (e.g. "volume 1, problem 1") as crisp title instead of generic filename
        if (parsedItem.comment && parsedItem.comment.length <= 80) {
          parsedItem.title = parsedItem.comment;
          parsedItem.comment = '';
        }
        if (parsedItem.stones.length === 0) throw new Error('The position has no stones.');
        items.push(parsedItem);
        ordinals.push(idx + 1);
      } catch (err: unknown) {
        failedChildren.push({ index: idx + 1, reason: errorText(err) });
      }
    }

    if (items.length > 0) {
      return {
        collectionTitle,
        collectionDescription,
        items,
        ordinals,
        problemCount: childBlocks.length,
        failedChildren,
      };
    }
  }

  // Case 3: Standard single-problem SGF
  return {
    items: [parseUnansweredSgfItem(fileName, singleBlock, idPrefix)],
    ordinals: [1],
    problemCount: 1,
    failedChildren: [],
  };
}

function extractStonesFromPosition(
  pos: ReturnType<typeof createPosition>
): Array<{ x: number; y: number; color: StoneColor }> {
  const stones: Array<{ x: number; y: number; color: StoneColor }> = [];
  for (let y = 0; y < pos.boardSize; y += 1) {
    for (let x = 0; x < pos.boardSize; x += 1) {
      const c = pos.board[y][x];
      if (c) stones.push({ x, y, color: c });
    }
  }
  return stones;
}

function pointToGtp(x: number, y: number, boardSize: number): string {
  const col = GTP_COLS[x] ?? '?';
  return `${col}${boardSize - y}`;
}

const RIGHT_WORDS = /正解|正确|正着|妙手|\b(?:right|correct|solved|solution|best)\b|\brichtig\b/i;
const WRONG_WORDS =
  /失败|错解|错误|不行|恶手|坏着|败着|(?:不|非|不是|并非)\s*(?:正解|正确|正着)|\b(?:wrong|fail|failure|fails|incorrect|mistake|bad)\b|\bnot (?:right|correct)\b|\bfalsch\b/i;

/**
 * Judges a line of the original book from the point of view of the side that solves the problem.
 * Praise or blame for the OTHER side's moves says nothing about whether the line is the answer:
 * "黑1错误，白2正着" is a failure diagram for Black.
 */
export function inferOriginalBranchOutcome(params: {
  comment: string;
  /** Side that plays the first move of the line. */
  solver: StoneColor;
  marks: ReadonlyArray<{ color: StoneColor; good: boolean; bad: boolean }>;
  isFirstBranch: boolean;
}): VariationOutcome {
  const { solver, marks, isFirstBranch } = params;
  const comment = params.comment.trim();
  // Written by our own export on moves that nobody has confirmed.
  if (/^UNKNOWN\b/.test(comment)) return 'unknown';
  // A caption at the start names the diagram and outranks the explanation that follows it.
  if (/^(?:失败|错解|错误|wrong|fail|falsch)/i.test(comment)) return 'wrong';
  if (/^(?:正解|正确|right|correct|solution|richtig)/i.test(comment)) return 'right';
  const isSideLine = /^(?:变化|参考|variation|reference|variante)/i.test(comment);

  let praised = false;
  let blamed = false;
  for (const clause of comment.split(/[，。；！？,.;!?\n·]+/)) {
    const side = /黑|\bblack\b|\bschwarz\b/i.exec(clause);
    const otherSide = /白|\bwhite\b|\bwei(?:ß|ss)\b/i.exec(clause);
    const first =
      side && otherSide ? (side.index < otherSide.index ? 'B' : 'W') : side ? 'B' : otherSide ? 'W' : null;
    if (first !== null && first !== solver) continue;
    if (WRONG_WORDS.test(clause)) blamed = true;
    else if (RIGHT_WORDS.test(clause)) praised = true;
  }
  const own = marks.filter((m) => m.color === solver);
  if (blamed || own.some((m) => m.bad)) return 'wrong';
  if (isSideLine) return 'unknown';
  if (praised || own.some((m) => m.good)) return 'right';
  return isFirstBranch ? 'right' : 'unknown';
}

/**
 * Extracts original answer branches (up to 16 lines) from an uploaded SGF that already contains moves,
 * transparently descending through MultiGo/Guanzipu wrapper nodes (`;C[正解图];B[rc]`, `;N[变化1];B[qb]`)
 * and nested ply-2 variations so the admin can visually compare original book answers vs KataGo.
 */
function extractOriginalSgfBranches(
  parsed: ReturnType<typeof parseSgf>,
  anchorNodeId?: string
): OriginalSgfBranch[] {
  const { tree, metadata } = parsed;
  const anchor = tree.nodes[anchorNodeId ?? tree.rootNodeId];
  if (!anchor || anchor.children.length === 0) return [];

  const branches: OriginalSgfBranch[] = [];
  const MAX_BRANCHES = 16;
  // Printed books put the answer first without saying so. Our own files state every outcome.
  const ownFile = /^FunWithGoAcademy\b/.test(tree.nodes[tree.rootNodeId].sgfProperties?.AP?.[0] ?? '');
  let firstIsAssumed = false;

  function collect(
    nodeId: string,
    moves: Array<{ x: number; y: number; color: StoneColor }>,
    pv: string[],
    comments: string[],
    marks: Array<{ color: StoneColor; good: boolean; bad: boolean }>,
    depth: number,
    knownFirst?: VariationOutcome
  ) {
    if (branches.length >= MAX_BRANCHES) return;
    const node = tree.nodes[nodeId];
    if (!node) return;

    const nextMoves = [...moves];
    const nextPv = [...pv];
    const nextComments = [...comments];
    const nextMarks = [...marks];

    const nodeName = node.sgfProperties?.N?.[0]?.trim();
    if (nodeName) nextComments.push(nodeName);
    if (node.comment?.trim()) nextComments.push(node.comment.trim());

    // Our own export marks every move, so the first one is read by itself: an unconfirmed
    // reply further down does not take back a confirmed first move.
    const firstOutcome =
      knownFirst ?? (node.move ? (outcomeOfSgfNode(node) ?? 'unknown') : undefined);

    const passed = nextPv[nextPv.length - 1] === 'PASS';
    if (node.move?.type === 'pass' && !passed) nextPv.push('PASS');
    if (node.move && node.move.type === 'play' && !passed) {
      nextMoves.push({ x: node.move.x, y: node.move.y, color: node.move.color });
      nextPv.push(pointToGtp(node.move.x, node.move.y, metadata.boardSize));
    }
    if (node.move) {
      const props = node.sgfProperties;
      nextMarks.push({
        color: node.move.color,
        good: Boolean(props?.TE || props?.IT),
        bad: Boolean(props?.BM),
      });
    }

    if (node.children.length === 0 || depth >= 20) {
      if (nextPv.length > 0) {
        const fullComment = Array.from(new Set(nextComments)).join(' · ');
        const idx = branches.length;
        const judge = (isFirstBranch: boolean) =>
          inferOriginalBranchOutcome({
            comment: fullComment,
            solver: nextMarks[0].color,
            marks: nextMarks,
            isFirstBranch,
          });
        const stated = ownFile ? (outcomeOfSgfNode(node) ?? 'unknown') : judge(false);
        const hintOutcome = idx === 0 && !ownFile ? judge(true) : stated;
        if (hintOutcome !== stated) firstIsAssumed = true;
        branches.push({
          label: nodeName && nodeName.length <= 16 ? nodeName : `#${idx + 1}`,
          firstGtp: nextPv[0],
          ...(nextPv[0] === 'PASS' ? {} : { firstX: nextMoves[0].x, firstY: nextMoves[0].y }),
          moves: nextMoves,
          pv: nextPv,
          comment: fullComment.slice(0, 180),
          hintOutcome,
          ...(idx === 0 ? { assumed: hintOutcome !== stated } : {}),
          ...(ownFile ? { firstOutcome } : {}),
        });
      }
      return;
    }

    // Explore all branches before move 1, and up to 3 sub-variations after move 1
    const maxFanout = nextPv.length === 0 ? 12 : 3;
    const kids = node.children.slice(0, maxFanout);
    for (const kidId of kids) {
      collect(kidId, nextMoves, nextPv, nextComments, nextMarks, depth + 1, firstOutcome);
      if (branches.length >= MAX_BRANCHES) break;
    }
  }

  for (const childId of anchor.children.slice(0, 12)) {
    collect(childId, [], [], [], [], 0);
    if (branches.length >= MAX_BRANCHES) break;
  }
  // The file names its answer further down, so the unmarked first line is not it.
  if (firstIsAssumed && branches.slice(1).some((b) => b.hintOutcome === 'right')) {
    branches[0].hintOutcome = 'unknown';
    branches[0].assumed = false;
  }
  return branches;
}

export type ComparisonVerdict = 'match' | 'diff' | 'none';

/** Branches saved by an earlier version did not say when the answer was only assumed. */
export function readOriginalBranches(saved: readonly OriginalSgfBranch[]): OriginalSgfBranch[] {
  const [first, ...rest] = saved;
  if (!first || first.assumed !== undefined || first.hintOutcome !== 'right') return [...saved];
  const stated = inferOriginalBranchOutcome({
    comment: first.comment ?? '',
    solver: first.moves[0]?.color ?? 'B',
    marks: [],
    isFirstBranch: false,
  });
  return [{ ...first, assumed: stated !== 'right' }, ...rest];
}

/**
 * Compares the FIRST MOVE of the book's answer with the computed right candidates. A match says
 * nothing about the rest of the line. Both sides need an answer. Most printed books never say
 * which line is theirs; `assumed` then tells that the first line was taken for it (ADR-006).
 */
export function compareOriginalWithKataGo(
  originalBranches: readonly OriginalSgfBranch[] | undefined,
  kataCandidates: readonly AutoSolvedCandidate[]
): {
  verdict: ComparisonVerdict;
  firstMoveMatch: boolean;
  originalPrimary: OriginalSgfBranch | null;
  /** The book's answer is a guess from the order of its lines, not something it states. */
  assumed: boolean;
  matchedKataIndex: number;
  originalInKataCandidate: AutoSolvedCandidate | null;
} {
  const targets = (originalBranches ?? []).filter((b) => (b.firstOutcome ?? b.hintOutcome) === 'right');
  const kataRights = kataCandidates.filter((c) => c.outcome === 'right');
  const assumed = targets[0]?.assumed === true;
  if (targets.length === 0 || kataRights.length === 0) {
    return {
      verdict: 'none',
      firstMoveMatch: false,
      originalPrimary: originalBranches?.[0] ?? null,
      assumed: false,
      matchedKataIndex: -1,
      originalInKataCandidate: null,
    };
  }
  const primary = targets[0];

  const hitIdx = kataRights.findIndex((kc) =>
    targets.some((ob) => ob.firstX === kc.x && ob.firstY === kc.y)
  );
  if (hitIdx >= 0) {
    return {
      verdict: 'match',
      firstMoveMatch: true,
      originalPrimary: primary,
      assumed,
      matchedKataIndex: hitIdx,
      originalInKataCandidate: kataRights[hitIdx],
    };
  }

  const foundAnywhere =
    kataCandidates.find(
      (kc) => kc.x === primary.firstX && kc.y === primary.firstY
    ) ?? null;

  return {
    verdict: 'diff',
    firstMoveMatch: false,
    originalPrimary: primary,
    assumed,
    matchedKataIndex: -1,
    originalInKataCandidate: foundAnywhere,
  };
}

/** "黑先" / "White to play" in a caption. "黑先手" (Black keeps sente) is not a turn marker. */
function turnFromText(text: string): StoneColor | undefined {
  const m =
    /([黑白])先(?!手|后|後)|\b(black|white)\s+to\s+(?:play|move|live|kill|win)\b|\b(schwarz|wei(?:ß|ss))\s+am\s+zug/iu.exec(
      text
    );
  if (!m) return undefined;
  return /^(?:黑|black|schwarz)$/i.test(m[1] ?? m[2] ?? m[3]) ? 'B' : 'W';
}

/**
 * Parses an uploaded SGF puzzle (typically without answers, or with linear setup moves)
 * into a clean initial position ready for KataGo auto-solving.
 */
export function parseUnansweredSgfItem(
  fileName: string,
  sgfText: string,
  idPrefix = 'autosolve'
): ParsedSgfSolveItem {
  const cleaned = sgfText.replace(/^\uFEFF/, '').trim();
  const parsed = parseSgf(cleaned, { lenient: true });
  const { tree, metadata, declared } = parsed;
  const root = tree.nodes[tree.rootNodeId];

  // The position may be spread over several nodes before the first move (header-only roots,
  // Black and White stones in separate nodes). Take every one of them.
  let anchor = root;
  let statedTurn: StoneColor | undefined = declared.rootToPlay;
  for (let cursor = root; cursor.children.length === 1; ) {
    const next = tree.nodes[cursor.children[0]];
    if (!next || next.move) break;
    cursor = next;
    if (next.setup || next.toPlay) anchor = next;
    if (next.toPlay) statedTurn = next.toPlay;
  }
  const anchorPos = getNodePosition(tree, anchor.id, { allowResumeAfterPasses: true });
  let stones = extractStonesFromPosition(anchorPos);
  statedTurn ??= turnFromText(`${root.sgfProperties?.GN?.[0] ?? ''}\n${root.comment ?? ''}\n${anchor.comment ?? ''}`);

  let toPlay: StoneColor = statedTurn ?? anchorPos.toPlay ?? 'B';
  let turnConflict: ParsedSgfSolveItem['turnConflict'];

  const allNodes = Object.values(tree.nodes);
  const moveNodes = allNodes.filter((n) => n.id !== root.id && Boolean(n.move));
  const hasBranches = allNodes.some((n) => n.children.length > 1);
  let originalBranches: OriginalSgfBranch[] | undefined;

  // If still NO setup stones (AB/AW) and SGF is a single linear sequence,
  // replay to the end so teachers can solve from that final board position.
  if (stones.length === 0 && moveNodes.length > 0 && !hasBranches) {
    let cursor = anchor;
    while (cursor.children.length === 1) {
      const next = tree.nodes[cursor.children[0]];
      if (!next) break;
      cursor = next;
    }
    const endPos = getNodePosition(tree, cursor.id, {
      allowResumeAfterPasses: true,
    });
    stones = extractStonesFromPosition(endPos);
    toPlay = endPos.toPlay;
  } else {
    if (stones.length > 0 && moveNodes.length > 0) {
      const extracted = extractOriginalSgfBranches(parsed, anchor.id);
      if (extracted.length > 0) {
        originalBranches = extracted;
        // Old books often carry a stale `PL[B]` although the answer starts with White. The
        // answer wins over the header, but the contradiction is reported, never hidden.
        const answer = extracted.find((b) => b.hintOutcome === 'right');
        const firstMove = (answer ?? extracted[0]).moves[0]?.color ?? moveNodes[0].move!.color;
        if (statedTurn && statedTurn !== firstMove) {
          turnConflict = { stated: statedTurn, firstMove };
        }
        if (answer || !statedTurn) toPlay = firstMove;
      }
    } else if (!statedTurn && anchor.children.length > 0) {
      const firstChild = tree.nodes[anchor.children[0]];
      if (firstChild?.move?.color) {
        toPlay = firstChild.move.color;
      }
    }
  }

  const rootProps = root.sgfProperties;
  const gn = rootProps?.GN?.[0]?.trim();
  const ev = rootProps?.EV?.[0]?.trim();
  const title =
    (gn && !/\.sgf$/i.test(gn) ? gn : '') || ev || cleanFileTitle(fileName);

  const uniqueSuffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    id: `${idPrefix}-${uniqueSuffix}`,
    fileName,
    title,
    boardSize: metadata.boardSize,
    stones,
    toPlay,
    ...(turnConflict ? { turnConflict } : {}),
    ...(declared.ruleset ? { ruleset: declared.ruleset } : {}),
    // The analysis service accepts -50..50; anything else in a problem file is a typo.
    ...(declared.komi !== undefined && Math.abs(declared.komi) <= 50
      ? { komi: declared.komi }
      : {}),
    ...(parsed.warnings.length > 0 ? { warnings: parsed.warnings } : {}),
    comment: root.comment?.trim() || anchor.comment?.trim() || '',
    hasExistingBranches:
      hasBranches || (stones.length > 0 && moveNodes.length > 0),
    existingMoveCount: moveNodes.length,
    ...(originalBranches ? { originalBranches } : {}),
    rawSgf: cleaned,
  };
}

/**
 * Computes a tight, padded focusBox around a local tsumego/tactical problem on 13×13 or 19×19.
 * Returns undefined on 9×9 or full-board problems so the whole board is shown cleanly.
 */
export function computeAutoFocusBox(
  boardSize: number,
  stones: ReadonlyArray<{ x: number; y: number }>,
  extraPoints: ReadonlyArray<{ x: number; y: number }> = [],
  pad = 2
): FocusBox | undefined {
  if (boardSize <= 9) return undefined;
  const pts = [
    ...stones.map((s) => ({ x: s.x, y: s.y })),
    ...extraPoints,
  ];
  if (pts.length === 0) return undefined;
  let minX = boardSize - 1;
  let maxX = 0;
  let minY = boardSize - 1;
  let maxY = 0;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  let minXClamped = Math.max(0, minX - pad);
  let minYClamped = Math.max(0, minY - pad);
  let maxXClamped = Math.min(boardSize - 1, maxX + pad);
  let maxYClamped = Math.min(boardSize - 1, maxY + pad);
  // Snap close-to-edge boxes all the way to the board border so corner/side 1st-line tesuji is never clipped
  if (minXClamped <= 2) minXClamped = 0;
  if (minYClamped <= 2) minYClamped = 0;
  if (maxXClamped >= boardSize - 3) maxXClamped = boardSize - 1;
  if (maxYClamped >= boardSize - 3) maxYClamped = boardSize - 1;
  if (
    maxXClamped - minXClamped + 1 >= boardSize * 0.78 &&
    maxYClamped - minYClamped + 1 >= boardSize * 0.78
  ) {
    return undefined;
  }
  return {
    minX: minXClamped,
    maxX: maxXClamped,
    minY: minYClamped,
    maxY: maxYClamped,
  };
}

/**
 * Replays a KataGo PV (GTP strings) against `goEngine` starting from `stones` + `toPlay`,
 * returning only the valid legal prefix (up to `maxPlies` moves).
 */
export function validatePvMoves(
  boardSize: BoardSize,
  stones: ReadonlyArray<{ x: number; y: number; color: StoneColor }>,
  toPlay: StoneColor,
  pv: readonly string[],
  maxPlies = 18
): Array<{ x: number; y: number; color: StoneColor }> {
  let pos = createPosition(boardSize, 0);
  for (const s of stones) {
    if (s.x >= 0 && s.x < boardSize && s.y >= 0 && s.y < boardSize) {
      pos.board[s.y][s.x] = s.color;
    }
  }
  pos = { ...pos, toPlay };

  const out: Array<{ x: number; y: number; color: StoneColor }> = [];
  let turn: StoneColor = toPlay;
  for (let i = 0; i < Math.min(pv.length, maxPlies); i += 1) {
    const raw = pv[i]?.trim().toUpperCase();
    if (!raw || raw === 'PASS') break;
    const pt = parseGtpPoint(raw, boardSize);
    if (!pt) break;
    const move: GameMove = { type: 'play', x: pt.x, y: pt.y, color: turn };
    try {
      pos = applyMove(pos, move, { allowResumeAfterPasses: true });
      out.push({ x: pt.x, y: pt.y, color: turn });
      turn = opposite(turn);
    } catch {
      break;
    }
  }
  return out;
}

/** Largest losses at which a second move still counts as equally good. */
const ALSO_RIGHT_MAX_SCORE_DROP = 1.0;
const ALSO_RIGHT_MAX_WINRATE_DROP = 10.0;

/**
 * Turns the service's candidate moves into right / wrong / unknown first moves.
 * The order is the service's (never re-sorted here). Only moves that were searched well enough
 * are judged: anything else stays `unknown` for a teacher to check, including the first one.
 */
export function extractCandidatesFromKataGo(
  boardSize: BoardSize,
  stones: ReadonlyArray<{ x: number; y: number; color: StoneColor }>,
  toPlay: StoneColor,
  bestMoves: readonly LivePositionBestMove[],
  maxPlies = 18
): AutoSolvedCandidate[] {
  const maxVisits = Math.max(0, ...bestMoves.map((m) => m.visits ?? 0));
  // Services older than the `verified` flag report visits; without either nothing is confirmed.
  const isVerified = (m: LivePositionBestMove) =>
    m.verified ?? (m.visits ?? 0) >= Math.max(12, Math.floor(maxVisits * 0.08));

  const seen = new Set<string>();
  const out: AutoSolvedCandidate[] = [];
  let top: LivePositionBestMove | null = null;

  bestMoves.forEach((m, i) => {
    const coordKey = `${m.x},${m.y}`;
    if (seen.has(coordKey)) return;
    seen.add(coordKey);

    const pvList = m.pv && m.pv.length > 0 ? m.pv : [m.gtp];
    const moves = validatePvMoves(boardSize, stones, toPlay, pvList, maxPlies);
    if (moves.length === 0) return;

    let outcome: VariationOutcome = 'unknown';
    let annotation: MoveAnnotationTag | undefined;
    if (isVerified(m)) {
      if (!top) {
        top = m;
        outcome = 'right';
        annotation = 'best';
      } else {
        const closeEnough =
          top.scoreLead - m.scoreLead <= ALSO_RIGHT_MAX_SCORE_DROP &&
          top.winrate - m.winrate <= ALSO_RIGHT_MAX_WINRATE_DROP;
        outcome = closeEnough ? 'right' : 'wrong';
        annotation = closeEnough ? 'good' : 'bad';
      }
    }

    const extraMoves: Array<Array<{ x: number; y: number; color: StoneColor }>> = [];
    for (const epv of m.extraPvs ?? []) {
      const validated = validatePvMoves(boardSize, stones, toPlay, epv, maxPlies);
      if (validated.length >= 2) extraMoves.push(validated);
    }
    const gtps = (line: ReadonlyArray<{ x: number; y: number }>) =>
      line.map((p) => pointToGtp(p.x, p.y, boardSize));

    out.push({
      id: `cand-${i}-${m.gtp}`,
      gtp: m.gtp,
      x: m.x,
      y: m.y,
      winrate: m.winrate,
      scoreLead: m.scoreLead,
      ...(typeof m.prior === 'number' && Number.isFinite(m.prior) ? { prior: m.prior } : {}),
      ...(typeof m.visits === 'number' ? { visits: m.visits } : {}),
      outcome,
      ...(annotation ? { annotation } : {}),
      pv: gtps(moves),
      moves,
      ...(extraMoves.length > 0 ? { extraPvs: extraMoves.map(gtps), extraMoves } : {}),
      ...(m.deepRefuted && outcome === 'wrong' ? { deepRefuted: true } : {}),
    });
  });

  return withDrops(out);
}

export interface EstimatedDifficultyResult {
  level: PuzzleLevel;
  /** Normalized difficulty score in 0..100. */
  score: number;
  reasonZh: string;
  reasonEn: string;
}

/**
 * Estimates problem difficulty level (`beginner` -> `4d+`) directly from KataGo's
 * zero-extra-cost signals:
 *  1) Neural-net raw policy `prior` of the winning move (blind-spot detector)
 *  2) Whether a WRONG move has higher `prior` than the winning move (human trap detector)
 *  3) Principal variation forcing depth (`pv.length`)
 *  4) Single-solution strictness vs multiple solutions, board size & local stone density.
 */
export function estimateKataGoDifficulty(params: {
  boardSize: BoardSize;
  stoneCount: number;
  candidates: readonly AutoSolvedCandidate[];
}): EstimatedDifficultyResult {
  const { boardSize, stoneCount, candidates } = params;
  if (candidates.length === 0) {
    return {
      level: '8k-4k',
      score: 45,
      reasonZh: '暂无候选数据',
      reasonEn: 'No candidates',
    };
  }

  const rights = candidates.filter((c) => c.outcome === 'right');
  const wrongs = candidates.filter((c) => c.outcome === 'wrong');
  const top = rights[0] ?? candidates[0];
  const topPrior =
    typeof top.prior === 'number' && top.prior > 0 ? top.prior : null;
  const pvLen = top.moves.length;

  let score = 0;
  const reasonsZh: string[] = [];
  const reasonsEn: string[] = [];

  // 1) Intuition / Blind-spot score from top move's raw neural-net prior (0..42 pts)
  if (topPrior !== null) {
    if (topPrior >= 0.55) {
      score += 6;
      reasonsZh.push(`第一感强(${Math.round(topPrior * 100)}%)`);
      reasonsEn.push(`intuitive ${Math.round(topPrior * 100)}%`);
    } else if (topPrior >= 0.35) {
      score += 15;
      reasonsZh.push(`较直观(${Math.round(topPrior * 100)}%)`);
      reasonsEn.push(`clear ${Math.round(topPrior * 100)}%`);
    } else if (topPrior >= 0.2) {
      score += 24;
      reasonsZh.push(`需细算(${Math.round(topPrior * 100)}%)`);
      reasonsEn.push(`tactical ${Math.round(topPrior * 100)}%`);
    } else if (topPrior >= 0.1) {
      score += 33;
      reasonsZh.push(`偏盲点(${Math.round(topPrior * 100)}%)`);
      reasonsEn.push(`tricky ${Math.round(topPrior * 100)}%`);
    } else {
      score += 42;
      reasonsZh.push(`强盲点妙手(${Math.round(topPrior * 100)}%)`);
      reasonsEn.push(`blind-spot ${Math.round(topPrior * 100)}%`);
    }
  } else {
    // Fallback if older backend didn't emit `prior`
    score += 22;
  }

  // 2) Trap detector: wrong move more tempting than the right move! (0..22 pts)
  const maxWrongPrior = wrongs.reduce(
    (best, w) => (typeof w.prior === 'number' && w.prior > best ? w.prior : best),
    0
  );
  const temptingWrongCount = wrongs.filter(
    (w) => (typeof w.prior === 'number' ? w.prior >= 0.1 : (w.scoreDrop ?? 0) >= 6)
  ).length;

  if (topPrior !== null && maxWrongPrior > topPrior) {
    score += 18;
    reasonsZh.push('含高诱惑陷阱');
    reasonsEn.push('strong trap');
  } else if (temptingWrongCount >= 2) {
    score += 11;
    reasonsZh.push(`${temptingWrongCount}处常见陷阱`);
    reasonsEn.push(`${temptingWrongCount} traps`);
  } else if (temptingWrongCount === 1) {
    score += 6;
  }

  // 3) Reading depth (forcing PV length) (0..24 pts)
  if (pvLen <= 2) {
    score += 4;
  } else if (pvLen <= 4) {
    score += 11;
  } else if (pvLen <= 6) {
    score += 17;
  } else if (pvLen <= 8) {
    score += 21;
  } else {
    score += 24;
  }
  reasonsZh.push(`${pvLen}手算路`);
  reasonsEn.push(`${pvLen}-ply`);

  // 4) Board size & local stone density (0..12 pts)
  if (boardSize === 9 && stoneCount <= 12) {
    score += 0;
  } else if (boardSize === 9) {
    score += 4;
  } else if (stoneCount >= 24) {
    score += 12;
  } else if (stoneCount >= 14) {
    score += 8;
  } else {
    score += 5;
  }

  // 5) Multi-solution relaxation (-6 pts)
  if (rights.length >= 2) {
    score -= 6;
    reasonsZh.push('双解');
    reasonsEn.push('multi-answer');
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  let level: PuzzleLevel;
  if (clamped <= 22) level = 'beginner';
  else if (clamped <= 40) level = '15k-9k';
  else if (clamped <= 56) level = '8k-4k';
  else if (clamped <= 71) level = '3k-1k';
  else if (clamped <= 85) level = '1d-3d';
  else level = '4d+';

  return {
    level,
    score: clamped,
    reasonZh: reasonsZh.join(' · '),
    reasonEn: reasonsEn.join(' · '),
  };
}

/** Everything a problem's answers need: the tree if there is one, else the fresh candidates. */
function answerTree(
  item: { moves?: readonly VariationMoveNode[]; candidates: readonly AutoSolvedCandidate[] },
  locale: 'zh' | 'en' | 'de'
): VariationMoveNode[] {
  return item.moves ? [...item.moves] : treeFromCandidates(item.candidates, locale);
}

function treePoints(nodes: readonly VariationMoveNode[]): Array<{ x: number; y: number }> {
  return nodes.flatMap((n) => [
    ...(n.pass || n.x === undefined || n.y === undefined ? [] : [{ x: n.x, y: n.y }]),
    ...treePoints(n.children),
  ]);
}

/**
 * Builds a pool-ready `AuthorDraftPuzzle` from a problem and its answer tree.
 * It is only `ready` when at least one first move is a confirmed answer.
 */
export function buildDraftFromSolvedCandidates(params: {
  item: ParsedSgfSolveItem;
  candidates: readonly AutoSolvedCandidate[];
  /** The full answer tree. Falls back to a tree built from `candidates`. */
  moves?: readonly VariationMoveNode[];
  unlistedMoves?: UnlistedMoves;
  humanVerified?: boolean;
  kataResult?: LivePositionCheckResult | null;
  title?: string;
  objective?: string;
  levels: readonly PuzzleLevel[];
  stage: PuzzleStage;
  topics: readonly PuzzleTopic[];
  customFocusBox?: FocusBox | null;
  collection?: {
    id: string;
    title: string;
    author?: string;
    index: number;
    licenseScope?: CollectionLicenseScope;
    /** ID the problem already has; keeps lectures that reference it intact. */
    problemId?: string;
  };
  locale?: 'zh' | 'en' | 'de';
}): AuthorDraftPuzzle {
  const { item, candidates, kataResult, levels, stage, topics, collection, locale = 'zh' } = params;
  const activeLevels: PuzzleLevel[] =
    levels.length > 0 ? [...levels] : ['beginner'];
  const activeTopics: PuzzleTopic[] =
    topics.length > 0 ? [...topics] : ['死活'];

  const moves = answerTree(params, locale);
  const { rightMoves, wrongMoves } = answersFromTree(item.boardSize, moves, candidates);
  const focusBox =
    params.customFocusBox ??
    computeAutoFocusBox(item.boardSize, item.stones, treePoints(moves));

  const turnLabel = TURN_LABELS[locale][item.toPlay];
  const defaultObjective =
    params.objective?.trim() ||
    item.comment ||
    (locale === 'de'
      ? `${turnLabel}: Finde den besten Zug.`
      : locale === 'en'
        ? `${turnLabel}: Find the best move.`
        : `${turnLabel}：请找出最佳一手。`);

  const main = rightMoves[0];
  const mainLabel = { zh: '正解', en: 'Answer:', de: 'Lösung:' }[locale];
  const summary = main && 'x' in main ? `${mainLabel} ${main.gtp}` : undefined;

  return {
    id: collection
      ? toPoolProblemId(
          collection.problemId ??
            resolveProblemId(undefined, collection.id, collection.index),
          collection.id
        )
      : `sgfsolve-${item.id}`,
    title: params.title?.trim() || item.title,
    kind: 'puzzle',
    boardSize: item.boardSize,
    stones: item.stones,
    toPlay: item.toPlay,
    objective: defaultObjective,
    rightMoves,
    wrongMoves,
    moves,
    ...(params.unlistedMoves ? { unlistedMoves: params.unlistedMoves } : {}),
    ...(params.humanVerified === true && hasRightAnswer(moves)
      ? { humanVerified: true }
      : {}),
    aiSummary: summary,
    explanation: summary,
    focusBox,
    scoreLead: main?.scoreLead,
    ownershipMap: kataResult?.ownershipMap ?? undefined,
    level: activeLevels[0],
    levels: activeLevels,
    stage,
    topic: activeTopics,
    aiHighlight: [],
    sourceGame: item.fileName,
    sourceCategory: 'teacher',
    poolSection: 'classical',
    ...(collection
      ? {
          collectionId: slugifyCollectionId(collection.id),
          collectionTitle: collection.title,
          ...(collection.author?.trim()
            ? { collectionAuthor: collection.author.trim() }
            : {}),
          collectionIndex: collection.index,
          ...(collection.licenseScope
            ? { licenseScope: collection.licenseScope, isOriginal: false as const }
            : {}),
        }
      : {}),
    status: hasRightAnswer(moves) ? 'ready' : 'draft',
  };
}

const TURN_LABELS: Record<'zh' | 'en' | 'de', Record<StoneColor, string>> = {
  zh: { B: '黑先', W: '白先' },
  en: { B: 'Black to play', W: 'White to play' },
  de: { B: 'Schwarz am Zug', W: 'Weiß am Zug' },
};

export interface CollectionBuildItemInput {
  parsed: ParsedSgfSolveItem;
  title: string;
  objective: string;
  levels: readonly PuzzleLevel[];
  stage: PuzzleStage;
  topics: readonly PuzzleTopic[];
  customFocusBox?: FocusBox | null;
  kataResult: LivePositionCheckResult | null;
  candidates: readonly AutoSolvedCandidate[];
  /** The full answer tree (source of truth). Falls back to a tree built from `candidates`. */
  moves?: readonly VariationMoveNode[];
  unlistedMoves?: UnlistedMoves;
  humanVerified?: boolean;
  /** 1-based place in the complete book; defaults to the position in `items`. */
  collectionIndex?: number;
  /** Set for problems that were imported with an ID. */
  assignedId?: AssignedProblemId;
}

/**
 * Exports an entire classical/non-original SGF collection (e.g. 官子谱, 玄玄棋经)
 * as a single ordered JSON bundle for the Fun with Tsumego app (`isOriginal: false`).
 * Never scatters into Academy's proprietary original problemPool.
 */
export function buildCollectionExport(params: {
  meta: CollectionMetaInput;
  items: readonly CollectionBuildItemInput[];
  onlySolved?: boolean;
  /** Highest number ever given out in this book, so that it is not used again after a deletion. */
  lastIndex?: number;
  locale?: 'zh' | 'en' | 'de';
}): TsumegoCollectionExport {
  const { meta, items, onlySolved = false, locale = 'zh' } = params;
  const colId = slugifyCollectionId(meta.id || meta.title);
  const colTitle = meta.title.trim() || colId;

  const problems: TsumegoCollectionProblemEntry[] = [];
  items.forEach((it, position) => {
    const moves = answerTree(it, locale);
    const isSolved = hasRightAnswer(moves);
    if (onlySolved && !isSolved) return;
    // Counted over the whole book, so leaving problems out never renumbers the others.
    const seq = it.collectionIndex ?? position + 1;
    const focusBox =
      it.customFocusBox ??
      computeAutoFocusBox(it.parsed.boardSize, it.parsed.stones, treePoints(moves));

    // Progress exports also keep the engine figures and the book's own lines, to resume later.
    problems.push({
      index: seq,
      id: resolveProblemId(it.assignedId, colId, seq),
      ...(!onlySolved ? { fileName: it.parsed.fileName } : {}),
      title: it.title.trim() || `${colTitle} #${seq}`,
      boardSize: it.parsed.boardSize,
      toPlay: it.parsed.toPlay,
      objective: it.objective.trim() || TURN_LABELS[locale][it.parsed.toPlay],
      stones: it.parsed.stones.map((s) => ({ x: s.x, y: s.y, color: s.color })),
      ...(focusBox ? { focusBox } : {}),
      levels: it.levels.length > 0 ? [...it.levels] : ['1d-3d'],
      stage: it.stage,
      topics: it.topics.length > 0 ? [...it.topics] : ['死活'],
      status: isSolved ? 'solved' : 'pending',
      ...(it.humanVerified === true && isSolved ? { humanVerified: true } : {}),
      moves,
      ...(it.unlistedMoves ? { unlistedMoves: it.unlistedMoves } : {}),
      ...(it.parsed.ruleset ? { ruleset: it.parsed.ruleset } : {}),
      ...(it.parsed.komi !== undefined ? { komi: it.parsed.komi } : {}),
      ...(!onlySolved && it.parsed.originalBranches?.length
        ? { originalBranches: it.parsed.originalBranches }
        : {}),
      ...(!onlySolved && it.kataResult
        ? {
            engine: {
              mode: it.kataResult.engine,
              visits: it.kataResult.visits,
              elapsedMs: it.kataResult.elapsedMs,
              blackWinrate: it.kataResult.blackWinrate,
              blackScoreLead: it.kataResult.blackScoreLead,
              ...(it.kataResult.effectiveKomi !== undefined
                ? { effectiveKomi: it.kataResult.effectiveKomi }
                : {}),
            },
          }
        : {}),
      ...(!onlySolved ? { candidates: structuredClone([...it.candidates]) } : {}),
    });
  });

  const solvedCount = problems.filter((p) => p.status === 'solved').length;

  return {
    schemaVersion: 1,
    format: 'fun-with-tsumego-collection',
    isOriginal: false,
    licenseScope: meta.licenseScope,
    collection: {
      id: colId,
      title: colTitle,
      author: meta.author.trim(),
      description: meta.description.trim(),
      exportedAt: new Date().toISOString(),
      totalProblems: problems.length,
      solvedCount,
      ...(onlySolved
        ? {}
        : { lastIndex: problems.reduce((max, p) => Math.max(max, p.index), params.lastIndex ?? 0) }),
    },
    problems,
  };
}

export function mapPuzzleLevelToTsumegoRank(level?: PuzzleLevel): {
  difficulty: FunWithTsumegoDifficulty;
  aiRank: string;
} {
  switch (level) {
    case 'beginner':
      return { difficulty: 'easy', aiRank: '20k' };
    case '15k-9k':
      return { difficulty: 'easy', aiRank: '12k' };
    case '8k-4k':
      return { difficulty: 'intermediate', aiRank: '6k' };
    case '3k-1k':
      return { difficulty: 'hard', aiRank: '2k' };
    case '1d-3d':
      return { difficulty: 'hard', aiRank: '2d' };
    case '4d+':
      return { difficulty: 'hard', aiRank: '4d' };
    default:
      return { difficulty: 'hard', aiRank: '2d' };
  }
}

function mapTsumegoRankToPuzzleLevel(
  aiRank?: unknown,
  difficulty?: unknown
): PuzzleLevel {
  if (typeof aiRank === 'string') {
    const m = aiRank.trim().match(/^~?\s*(\d{1,2})\s*([kdKD])/);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      const u = m[2].toLowerCase();
      if (u === 'k') {
        if (n >= 16) return 'beginner';
        if (n >= 9) return '15k-9k';
        if (n >= 4) return '8k-4k';
        return '3k-1k';
      }
      return n >= 4 ? '4d+' : '1d-3d';
    }
  }
  if (difficulty === 'easy') return '15k-9k';
  if (difficulty === 'intermediate') return '8k-4k';
  return '1d-3d';
}

/** Fun with Tsumego rejects trees deeper than this. */
const MAX_NATIVE_DEPTH = 128;

/** Copies a tree into the native format, leaving out only moves that are illegal on the board. */
function toNativeMoves(
  nodes: readonly VariationMoveNode[],
  pos: ReturnType<typeof createPosition>,
  expectedColor: StoneColor,
  depth = 0,
  parentComment = ''
): FunWithTsumegoMoveNode[] {
  if (depth >= MAX_NATIVE_DEPTH) return [];
  const seen = new Set<string>();
  const out: FunWithTsumegoMoveNode[] = [];
  for (const node of nodes) {
    const move = nodeToGameMove(node);
    const key = move.type === 'pass' ? 'pass' : `${move.x},${move.y}`;
    if (node.color !== expectedColor || seen.has(key)) continue;

    let nextPos: ReturnType<typeof createPosition>;
    try {
      nextPos = applyMove(pos, move, { allowResumeAfterPasses: true });
    } catch {
      continue;
    }
    seen.add(key);

    const comment = node.comment?.trim() ?? '';
    // An unmarked first move was never confirmed. Deeper unmarked moves stay unmarked.
    const outcome = node.outcome ?? (depth === 0 ? 'unknown' : undefined);
    out.push({
      color: node.color,
      x: move.type === 'pass' ? -1 : move.x,
      y: move.type === 'pass' ? -1 : move.y,
      ...(move.type === 'pass' ? { pass: true } : {}),
      ...(outcome ? { outcome } : {}),
      ...(node.annotation ? { annotation: node.annotation } : {}),
      ...(node.source === 'teacher' ? { source: 'teacher' as const } : {}),
      ...(comment && comment !== parentComment ? { comment } : {}),
      children: toNativeMoves(
        node.children ?? [],
        nextPos,
        opposite(node.color),
        depth + 1,
        comment || parentComment
      ),
    });
  }
  return out;
}

function hasWinningMoveNode(nodes: readonly FunWithTsumegoMoveNode[]): boolean {
  for (const n of nodes) {
    if (n.outcome === 'right') return true;
    if (n.children.length > 0 && hasWinningMoveNode(n.children)) return true;
  }
  return false;
}

/**
 * Converts a `TsumegoCollectionExport` into Fun with Tsumego's native canonical JSON array (`Puzzle[]`)
 * that passes `parsePuzzleArray` and `validatePuzzleSemantics` with zero errors/warnings.
 */
export function convertCollectionExportToFunWithTsumego(
  exported: TsumegoCollectionExport
): { puzzles: FunWithTsumegoPuzzle[]; skipped: number } {
  const sourceLabel = exported.collection.author
    ? `${exported.collection.title} (${exported.collection.author})`
    : exported.collection.title || exported.collection.id || 'Fun with Go Academy';

  const puzzles: FunWithTsumegoPuzzle[] = [];
  const usedIds = new Set<string>();
  let skipped = 0;

  for (let i = 0; i < exported.problems.length; i += 1) {
    const prob = exported.problems[i];
    if (!prob.moves || prob.moves.length === 0) {
      skipped += 1;
      continue;
    }

    const size = prob.boardSize;
    const seenSetup = new Set<string>();
    const blackStones: [number, number][] = [];
    const whiteStones: [number, number][] = [];
    const basePos = createPosition(size, 0);

    for (const s of prob.stones) {
      if (
        !Number.isInteger(s.x) ||
        !Number.isInteger(s.y) ||
        s.x < 0 ||
        s.y < 0 ||
        s.x >= size ||
        s.y >= size
      ) {
        continue;
      }
      const k = `${s.x},${s.y}`;
      if (seenSetup.has(k)) continue;
      seenSetup.add(k);
      basePos.board[s.y][s.x] = s.color;
      if (s.color === 'B') blackStones.push([s.x, s.y]);
      else whiteStones.push([s.x, s.y]);
    }
    const startPos = { ...basePos, toPlay: prob.toPlay };

    const moves = toNativeMoves(prob.moves, startPos, prob.toPlay);
    if (moves.length === 0 || !hasWinningMoveNode(moves)) {
      skipped += 1;
      continue;
    }

    let id = prob.id?.trim() || resolveProblemId(undefined, exported.collection.id, prob.index);
    if (usedIds.has(id)) {
      let n = 2;
      while (usedIds.has(`${id}-${n}`)) n += 1;
      id = `${id}-${n}`;
    }
    usedIds.add(id);

    const { difficulty, aiRank } = mapPuzzleLevelToTsumegoRank(prob.levels?.[0]);
    const cleanTitle = prob.title?.trim() || `${exported.collection.title} #${i + 1}`;
    const cleanComment =
      prob.objective?.trim() ||
      (prob.toPlay === 'B' ? 'Black to play.' : 'White to play.');

    puzzles.push({
      id,
      difficulty,
      title: cleanTitle,
      source: sourceLabel,
      boardSize: size,
      playerToMove: prob.toPlay,
      comment: cleanComment,
      blackStones,
      whiteStones,
      moves,
      aiRank,
      unlistedMoves: prob.unlistedMoves ?? 'wrong',
      academy: {
        collectionId: exported.collection.id,
        collectionTitle: exported.collection.title,
        ...(exported.collection.author ? { collectionAuthor: exported.collection.author } : {}),
        collectionIndex: prob.index,
        licenseScope: exported.licenseScope,
        levels: prob.levels,
        stage: prob.stage,
        topics: prob.topics,
        ...(prob.focusBox ? { focusBox: prob.focusBox } : {}),
        ...(prob.ruleset ? { ruleset: prob.ruleset } : {}),
        ...(prob.komi !== undefined ? { komi: prob.komi } : {}),
        ...(prob.humanVerified === true ? { humanVerified: true } : {}),
      },
    });
  }

  return { puzzles, skipped };
}

/**
 * Exports all solved problems directly as Fun with Tsumego's native canonical JSON array (`Puzzle[]`).
 * Ready to drag-and-drop into Fun with Tsumego's Pack Importer with exact difficulty + aiRank + refutation trees.
 */
export function buildFunWithTsumegoExport(params: {
  meta: CollectionMetaInput;
  items: readonly CollectionBuildItemInput[];
  locale?: 'zh' | 'en' | 'de';
}): { puzzles: FunWithTsumegoPuzzle[]; skipped: number } {
  const exported = buildCollectionExport({
    meta: params.meta,
    items: params.items,
    onlySolved: true,
    locale: params.locale,
  });
  return convertCollectionExportToFunWithTsumego(exported);
}

export interface SkippedEntry {
  /** 1-based place in the file. */
  index: number;
  id?: string;
  reason: string;
}

export interface ParsedCollectionJson {
  meta: CollectionMetaInput;
  problems: TsumegoCollectionProblemEntry[];
  /** Entries that could not be used. The others are still imported. */
  invalid: SkippedEntry[];
  /** Highest number ever given out in this book; new problems continue after it. */
  lastIndex: number;
  /** The book name inside the titles when it contradicts the stated source. */
  suspectedTitle?: string;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function readBoardSize(value: unknown): BoardSize {
  if (value === 9 || value === 13 || value === 19) return value;
  throw new Error(`board size ${JSON.stringify(value)} is not supported (9, 13 or 19)`);
}

function readColor(value: unknown, field: string): StoneColor {
  if (value === 'B' || value === 'W') return value;
  throw new Error(`${field} must be B or W`);
}

function checkStones(
  stones: Array<{ x: number; y: number; color: StoneColor }>,
  boardSize: number
): Array<{ x: number; y: number; color: StoneColor }> {
  if (stones.length === 0) throw new Error('the position has no stones');
  const seen = new Set<string>();
  for (const { x, y } of stones) {
    const onBoard = [x, y].every((n) => Number.isInteger(n) && n >= 0 && n < boardSize);
    if (!onBoard) throw new Error(`stone (${x}, ${y}) is outside the board`);
    if (seen.has(`${x},${y}`)) throw new Error(`two stones on (${x}, ${y})`);
    seen.add(`${x},${y}`);
  }
  return stones;
}

function readFocusBox(value: unknown, boardSize: number): FocusBox | undefined {
  const box = asRecord(value);
  if (!box) return undefined;
  const { minX, maxX, minY, maxY } = box as Record<string, number>;
  const ok =
    [minX, maxX, minY, maxY].every((n) => Number.isInteger(n) && n >= 0 && n < boardSize) &&
    minX <= maxX &&
    minY <= maxY;
  return ok ? { minX, maxX, minY, maxY } : undefined;
}

const readLevels = (value: unknown): PuzzleLevel[] =>
  Array.isArray(value)
    ? value.flatMap((v) => normalizeLegacyLevel(v) ?? [])
    : [];
const readTopics = (value: unknown): PuzzleTopic[] =>
  Array.isArray(value) ? (value.filter((v) => asText(v) !== '') as PuzzleTopic[]) : [];
const readStage = (value: unknown): PuzzleStage =>
  value === '布局' || value === '收官' ? value : '中盘';
const readLicense = (value: unknown): CollectionLicenseScope | undefined =>
  value === 'public_domain_classical' || value === 'external_non_original' ? value : undefined;
const readUnlisted = (value: unknown): { unlistedMoves?: UnlistedMoves } =>
  value === 'wrong' || value === 'uncovered' ? { unlistedMoves: value } : {};
function readRules(source: Record<string, unknown>): { ruleset?: GoRuleset; komi?: number } {
  return {
    ...(source.ruleset === 'japanese' || source.ruleset === 'chinese'
      ? { ruleset: source.ruleset }
      : {}),
    ...(typeof source.komi === 'number' && Math.abs(source.komi) <= 50
      ? { komi: source.komi }
      : {}),
  };
}

/** Earlier versions stored made-up figures on lines nobody had measured. */
function readMeasuredCandidates(value: unknown): AutoSolvedCandidate[] {
  if (!Array.isArray(value)) return [];
  return (value as AutoSolvedCandidate[])
    .filter((c) => asRecord(c) && Number.isInteger(c.x) && Number.isInteger(c.y))
    .map((c) => {
      if (!/^(?:manual|orig|rebuilt)-/.test(String(c.id))) return c;
      const clean = { ...c };
      delete clean.winrate;
      delete clean.scoreLead;
      delete clean.winrateDrop;
      delete clean.scoreDrop;
      return clean;
    });
}

/**
 * Answers of a saved problem: its tree, or for older saves a tree built from the candidates,
 * without the figures that earlier versions made up.
 */
export function restoreAnswers(
  boardSize: number,
  savedMoves: readonly VariationMoveNode[] | undefined,
  savedCandidates: unknown
): { moves: VariationMoveNode[]; candidates: AutoSolvedCandidate[] } {
  const measured = readMeasuredCandidates(savedCandidates);
  if (!savedMoves || savedMoves.length === 0) {
    const built = treeFromCandidates(measured);
    return { moves: built, candidates: candidatesFromTree(boardSize, built, measured) };
  }
  const unmeasured = new Set(
    measured.filter((c) => c.scoreLead === undefined).map((c) => `${c.x},${c.y}`)
  );
  const clear = (node: VariationMoveNode): VariationMoveNode => {
    const copy = { ...node, children: node.children.map(clear) };
    delete copy.blackWinrate;
    delete copy.blackScoreLead;
    return copy;
  };
  const moves = savedMoves.map((n) => (unmeasured.has(`${n.x},${n.y}`) ? clear(n) : n));
  return { moves, candidates: candidatesFromTree(boardSize, moves, measured) };
}

/** Whether ALL entries carry our own ID format with one and the same book in front. */
function commonBookId(entries: readonly unknown[]): string | null {
  let common: string | null = null;
  for (const entry of entries) {
    const own = parseProblemId(asText(asRecord(entry)?.id));
    if (!own || (common !== null && own.collectionId !== common)) return null;
    common = own.collectionId;
  }
  return common;
}

/** Book name most titles start with ("官子谱上卷第5题" -> "官子谱"), if there is one. */
function bookNameInTitles(titles: readonly string[]): string | null {
  const counts = new Map<string, number>();
  for (const title of titles) {
    const name = /^(.+?)\s*(?:[上中下]卷|第\s*[\d一二三四五六七八九十]+\s*[卷册章题部图])/.exec(title)?.[1];
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const best = [...counts].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= titles.length * 0.8 ? best[0] : null;
}

function finishImport(
  meta: CollectionMetaInput,
  problems: TsumegoCollectionProblemEntry[],
  invalid: SkippedEntry[],
  statedLastIndex?: unknown
): ParsedCollectionJson {
  // Two entries with one ID would overwrite each other later on: keep the first.
  const ids = new Set<string>();
  const unique = problems.filter((p) => {
    if (!ids.has(p.id)) return Boolean(ids.add(p.id));
    invalid.push({ index: p.index, id: p.id, reason: 'this ID appears twice in the file' });
    return false;
  });
  if (unique.length === 0) {
    const first = invalid[0];
    throw new Error(
      first
        ? `No usable problem in this file. Entry ${first.index}: ${first.reason}.`
        : 'This file contains no problems.'
    );
  }
  const inTitles = bookNameInTitles(unique.map((p) => p.title));
  const statedName = `${meta.title} ${meta.id}`.toLowerCase();
  const suspectedTitle =
    inTitles && !statedName.includes(inTitles.toLowerCase()) ? inTitles : undefined;
  // Entries that could not be read keep their ID too: a repaired file may bring them back.
  const unread = invalid.map(({ id }) => ({ id }));
  const lastIndex = highestIndex(meta.id, [...unique, ...unread], statedLastIndex);
  return { meta, problems: unique, invalid, lastIndex, ...(suspectedTitle ? { suspectedTitle } : {}) };
}

/** Reads each entry on its own, so that one damaged problem never blocks the rest. */
function readEntries(
  entries: readonly unknown[],
  read: (entry: Record<string, unknown>, position: number) => TsumegoCollectionProblemEntry
): { problems: TsumegoCollectionProblemEntry[]; invalid: SkippedEntry[] } {
  const problems: TsumegoCollectionProblemEntry[] = [];
  const invalid: SkippedEntry[] = [];
  entries.forEach((raw, position) => {
    const entry = asRecord(raw);
    const id = asText(entry?.id);
    try {
      if (!entry) throw new Error('not a problem object');
      problems.push(read(entry, position));
    } catch (err: unknown) {
      invalid.push({ index: position + 1, ...(id ? { id } : {}), reason: errorText(err) });
    }
  });
  return { problems, invalid };
}

function parseNativeArray(entries: readonly unknown[]): ParsedCollectionJson {
  const first = asRecord(entries[0]);
  const details = asRecord(first?.academy);
  // Older exports only had `source = "Title (Author)"`; their IDs still name the book.
  const source = asText(first?.source);
  const named = /^(.*\S)\s*\(([^()]+)\)$/.exec(source);
  const bookId = asText(details?.collectionId) || commonBookId(entries);
  const splitSource = named && bookId && slugifyCollectionId(named[1]) === bookId;
  const title =
    asText(details?.collectionTitle) || (splitSource ? named[1] : source) || 'Imported Tsumego Pack';
  const meta: CollectionMetaInput = {
    id: bookId || slugifyCollectionId(title),
    title,
    author: asText(details?.collectionAuthor) || (splitSource ? named[2] : ''),
    description: '',
    licenseScope: readLicense(details?.licenseScope) ?? 'external_non_original',
  };

  const { problems, invalid } = readEntries(entries, (p, position) => {
    const own = asRecord(p.academy) ?? {};
    const boardSize = readBoardSize(p.boardSize);
    const toPlay = readColor(p.playerToMove, 'playerToMove');
    if (!Array.isArray(p.blackStones) && !Array.isArray(p.whiteStones)) {
      throw new Error('blackStones and whiteStones are missing');
    }
    const place = (list: unknown, color: StoneColor) =>
      (Array.isArray(list) ? list : []).map((pt: unknown) => {
        if (!Array.isArray(pt) || pt.length !== 2) throw new Error('a stone is not an [x, y] pair');
        return { x: Number(pt[0]), y: Number(pt[1]), color };
      });
    const stones = checkStones(
      [...place(p.blackStones, 'B'), ...place(p.whiteStones, 'W')],
      boardSize
    );
    const moves = normalizeVariationTree(p.moves ?? [], boardSize, 'moves');
    const id = asText(p.id);
    const index = Number.isInteger(own.collectionIndex)
      ? (own.collectionIndex as number)
      : ((bookId && parseProblemId(id)?.collectionIndex) || position + 1);
    const levels = readLevels(own.levels);
    const focusBox = readFocusBox(own.focusBox, boardSize);
    return {
      index,
      id: id || resolveProblemId(undefined, meta.id, index),
      fileName: `${String(index).padStart(3, '0')}.sgf`,
      title: asText(p.title) || `${meta.title} #${index}`,
      boardSize,
      toPlay,
      objective: typeof p.comment === 'string' ? p.comment : '',
      stones,
      ...(focusBox ? { focusBox } : {}),
      levels: levels.length > 0 ? levels : [mapTsumegoRankToPuzzleLevel(p.aiRank, p.difficulty)],
      stage: readStage(own.stage),
      topics: readTopics(own.topics).length > 0 ? readTopics(own.topics) : ['死活'],
      status: hasRightAnswer(moves) ? 'solved' : 'pending',
      ...(own.humanVerified === true && hasRightAnswer(moves) ? { humanVerified: true } : {}),
      moves,
      ...readUnlisted(p.unlistedMoves),
      ...readRules(own),
      ...(moves.length > 0 ? { candidates: candidatesFromTree(boardSize, moves) } : {}),
    };
  });
  return finishImport(meta, problems, invalid);
}

/**
 * Parses either a `fun-with-tsumego-collection` progress JSON OR a native Fun with Tsumego
 * canonical JSON puzzle array (`[...]`) so admins can resume or re-edit any exported collection.
 * The `moves` tree is kept as it is; candidates are only derived from it.
 */
export function parseCollectionExportJson(rawText: string): ParsedCollectionJson {
  const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  if (Array.isArray(parsed)) return parseNativeArray(parsed);

  const obj = asRecord(parsed);
  if (!obj) {
    throw new Error('Invalid collection JSON: expected a root object or puzzle array.');
  }
  if (obj.format !== 'fun-with-tsumego-collection' || !Array.isArray(obj.problems)) {
    throw new Error(
      'Unsupported JSON format: expected a Fun with Tsumego puzzle array or Academy progress JSON.'
    );
  }
  const col = asRecord(obj.collection) ?? {};
  const meta: CollectionMetaInput = {
    id: asText(col.id) || 'collection',
    title: asText(col.title) || 'Untitled Collection',
    author: asText(col.author),
    description: asText(col.description),
    licenseScope: readLicense(obj.licenseScope) ?? 'public_domain_classical',
  };

  const { problems, invalid } = readEntries(obj.problems, (p, position) => {
    const boardSize = readBoardSize(p.boardSize);
    if (!Array.isArray(p.stones)) throw new Error('stones are missing');
    const stones = checkStones(
      p.stones.map((raw: unknown) => {
        const s = asRecord(raw);
        return { x: Number(s?.x), y: Number(s?.y), color: readColor(s?.color, 'stone color') };
      }),
      boardSize
    );
    const { moves, candidates } = restoreAnswers(
      boardSize,
      normalizeVariationTree(p.moves ?? [], boardSize, 'moves'),
      p.candidates
    );
    const index =
      Number.isInteger(p.index) && (p.index as number) > 0
        ? (p.index as number)
        : (indexInBook(asText(p.id), meta.id) ?? position + 1);
    const focusBox = readFocusBox(p.focusBox, boardSize);
    const levels = readLevels(p.levels);
    const topics = readTopics(p.topics);
    return {
      index,
      id: asText(p.id) || resolveProblemId(undefined, meta.id, index),
      fileName: asText(p.fileName) || `${String(index).padStart(3, '0')}.sgf`,
      title: asText(p.title) || `${meta.title} #${index}`,
      boardSize,
      toPlay: readColor(p.toPlay, 'toPlay'),
      objective: typeof p.objective === 'string' ? p.objective : '',
      stones,
      ...(focusBox ? { focusBox } : {}),
      levels: levels.length > 0 ? levels : ['1d-3d'],
      stage: readStage(p.stage),
      topics: topics.length > 0 ? topics : ['死活'],
      status: hasRightAnswer(moves) ? 'solved' : 'pending',
      ...(p.humanVerified === true && hasRightAnswer(moves) ? { humanVerified: true } : {}),
      moves,
      ...readUnlisted(p.unlistedMoves),
      ...readRules(p),
      ...(Array.isArray(p.originalBranches) && p.originalBranches.length > 0
        ? { originalBranches: readOriginalBranches(p.originalBranches as OriginalSgfBranch[]) }
        : {}),
      ...(asRecord(p.engine)
        ? { engine: p.engine as TsumegoCollectionProblemEntry['engine'] }
        : {}),
      ...(moves.length > 0 ? { candidates } : {}),
    };
  });
  return finishImport(meta, problems, invalid, col.lastIndex);
}

function tagLeafOutcomesForSgf(
  nodes: readonly VariationMoveNode[],
  isFirstMove = true
): VariationMoveNode[] {
  return nodes.map((n) => {
    const children =
      n.children.length > 0 ? tagLeafOutcomesForSgf(n.children, false) : [];
    const isLeaf = children.length === 0;
    let comment = n.comment ?? '';
    if ((isLeaf || isFirstMove) && n.outcome !== 'right' && n.outcome !== 'wrong') {
      // SGF has no property for "not confirmed"; without a word it would be read as an answer.
      comment = comment ? `UNKNOWN — ${comment}` : 'UNKNOWN';
    } else if (isLeaf) {
      if (n.outcome === 'right' && !/\bRIGHT\b/i.test(comment)) {
        comment = comment ? `RIGHT — ${comment}` : 'RIGHT';
      } else if (n.outcome === 'wrong' && !/\bWRONG\b/i.test(comment)) {
        comment = comment ? `WRONG — ${comment}` : 'WRONG';
      }
    }
    return {
      ...n,
      ...(comment ? { comment } : {}),
      children,
    };
  });
}

/**
 * Exports all solved problems in a collection as a standard FF[4] multi-game SGF file
 * with `TE[1]`/`BM[1]` + `C[RIGHT]`/`C[WRONG]`/`C[UNKNOWN]` leaf markers (compatible with Fun with Tsumego,
 * Sabaki, MultiGo, and standard SGF tsumego importers; typically ~200 bytes/problem!).
 * For reading in other programs: IDs, levels, tags and the unlisted-move rule have no place in
 * SGF. The JSON export is the one to import again.
 */
export function buildSolvedCollectionSgf(params: {
  meta: CollectionMetaInput;
  items: readonly CollectionBuildItemInput[];
  locale?: 'zh' | 'en' | 'de';
}): { sgf: string; count: number } {
  const exported = buildCollectionExport({
    meta: params.meta,
    items: params.items,
    onlySolved: true,
    locale: params.locale,
  });
  const sgfBlocks: string[] = [];
  for (const prob of exported.problems) {
    if (!prob.moves || prob.moves.length === 0) continue;
    const taggedMoves = tagLeafOutcomesForSgf(prob.moves);
    const levelLabel = prob.levels[0] ? ` [${prob.levels[0]}]` : '';
    const sgf = exportPuzzleToSgf({
      title: `${prob.title}${levelLabel}`,
      boardSize: prob.boardSize,
      toPlay: prob.toPlay,
      objective: prob.objective,
      stones: prob.stones,
      moves: taggedMoves,
      ruleset: prob.ruleset,
      komi: prob.komi,
    });
    sgfBlocks.push(sgf);
  }
  return {
    sgf: sgfBlocks.join('\n'),
    count: sgfBlocks.length,
  };
}

export interface ParsedPoolCollectionImport {
  collectionId: string;
  collectionTitle: string;
  collectionAuthor: string;
  totalInFile: number;
  /** Problems without any answer yet. */
  skippedUnsolved: number;
  /** Problems with answers, none of which is confirmed as right. */
  skippedNoRight: number;
  /** Entries that are damaged or repeat an ID, with the reason. */
  invalid: SkippedEntry[];
  /** The book name inside the titles when it contradicts the stated source. */
  suspectedTitle?: string;
  drafts: AuthorDraftPuzzle[];
}

function isFunWithTsumegoArrayElement(val: unknown): boolean {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  return (
    Array.isArray(obj.blackStones) ||
    Array.isArray(obj.whiteStones) ||
    obj.playerToMove === 'B' ||
    obj.playerToMove === 'W'
  );
}

/**
 * Detects and converts EITHER:
 *  1) Fun with Tsumego native canonical JSON array (`*_tsumego.json`, `[...]`)
 *  2) Academy auto-solve collection/progress JSON (`*_progress.json` / `*_solved.json`, `{ format: 'fun-with-tsumego-collection', problems: [...] }`)
 * directly into independent `📚 经典死活名谱` `AuthorDraftPuzzle[]` ready for `saveBatchToPool`.
 *
 * Returns `null` for legacy Academy `{ puzzles: [...] }` packs so the caller can route them
 * to `VariationReviewModal` as before.
 */
export function parseSolvedJsonForPoolImport(
  rawText: string,
  fileName = '',
  locale: 'zh' | 'en' | 'de' = 'zh'
): ParsedPoolCollectionImport | null {
  const cleaned = rawText.replace(/^\uFEFF/, '').trim();
  const parsed: unknown = JSON.parse(cleaned);

  const isCollectionObj =
    Boolean(parsed) &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    (parsed as Record<string, unknown>).format === 'fun-with-tsumego-collection' &&
    Array.isArray((parsed as Record<string, unknown>).problems);

  const isTsumegoArray =
    Array.isArray(parsed) &&
    parsed.length > 0 &&
    parsed.some(isFunWithTsumegoArrayElement);

  if (!isCollectionObj && !isTsumegoArray) {
    return null;
  }

  const { meta, problems, invalid, suspectedTitle } = parseCollectionExportJson(cleaned);
  const fallbackTitleFromFile = fileName
    .replace(/^.*[/\\]/, '')
    .replace(/(?:_tsumego|_progress|_solved)?\.json$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();

  const effectiveTitle =
    meta.title &&
    meta.title !== 'Imported Tsumego Pack' &&
    meta.title !== 'Untitled Collection'
      ? meta.title
      : fallbackTitleFromFile || meta.title || 'Classical Tsumego Book';
  const effectiveId = slugifyCollectionId(
    meta.id && meta.id !== 'imported-tsumego-pack' && meta.id !== 'collection'
      ? meta.id
      : effectiveTitle
  );

  const drafts: AuthorDraftPuzzle[] = [];
  let skippedUnsolved = 0;
  let skippedNoRight = 0;

  for (const prob of problems) {
    if (prob.moves.length === 0) {
      skippedUnsolved += 1;
      continue;
    }
    if (!hasRightAnswer(prob.moves)) {
      skippedNoRight += 1;
      continue;
    }
    drafts.push(
      buildDraftFromSolvedCandidates({
        item: {
          id: prob.id,
          fileName: prob.fileName ?? `${prob.id}.sgf`,
          title: prob.title,
          boardSize: prob.boardSize,
          stones: prob.stones,
          toPlay: prob.toPlay,
          comment: prob.objective,
          hasExistingBranches: false,
          existingMoveCount: 0,
          rawSgf: '',
        },
        candidates: prob.candidates ?? [],
        moves: prob.moves,
        unlistedMoves: prob.unlistedMoves,
        humanVerified: prob.humanVerified,
        title: prob.title,
        objective: prob.objective,
        levels: prob.levels,
        stage: prob.stage,
        topics: prob.topics,
        customFocusBox: prob.focusBox ?? null,
        collection: {
          id: effectiveId,
          title: effectiveTitle,
          author: meta.author || undefined,
          index: prob.index,
          licenseScope: meta.licenseScope,
          problemId: prob.id,
        },
        locale,
      })
    );
  }

  return {
    collectionId: effectiveId,
    collectionTitle: effectiveTitle,
    collectionAuthor: meta.author,
    totalInFile: problems.length + invalid.length,
    skippedUnsolved,
    skippedNoRight,
    invalid,
    ...(suspectedTitle ? { suspectedTitle } : {}),
    drafts,
  };
}

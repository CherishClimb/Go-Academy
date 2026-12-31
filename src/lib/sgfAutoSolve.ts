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
import {
  buildUnifiedMoveTree,
  exportPuzzleToSgf,
  mergeSequenceIntoTree,
} from './variationTree.ts';
import type { AuthorDraftPuzzle } from '../types/curriculum.ts';
import type {
  FocusBox,
  MoveAnnotationTag,
  PuzzleAnswer,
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
  status: 'pending' | 'solved';
  /** Unified interactive variation tree: contains BOTH right moves (with dual defenses) AND wrong moves (with deep refutations & comments). */
  moves: VariationMoveNode[];
  /** Preserved in progress exports so teachers can keep comparing original book answers after resume. */
  originalBranches?: OriginalSgfBranch[];
  /** Only included in progress/resume exports (omitted from lean Fun with Tsumego published JSON to save ~75% space). */
  engine?: {
    mode: 'cpu' | 'gpu';
    visits: number;
    elapsedMs: number;
    blackWinrate: number;
    blackScoreLead: number;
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
  children: FunWithTsumegoMoveNode[];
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
  unlistedMoves?: 'wrong' | 'uncovered';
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
  };
  problems: TsumegoCollectionProblemEntry[];
}

export function slugifyCollectionId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return clean || 'tsumego-collection';
}

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

/** Natural numeric filename ordering so `2.sgf` precedes `10.sgf` and `001.sgf` precedes `010.sgf`. */
export function compareSgfFileNames(a: string, b: string): number {
  return naturalCollator.compare(a, b);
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
      /(?:^|[\s/\\_-])(?:(volume|vol\.?|part|chapter|book)\s*0*(\d+)|第\s*0*(\d+)\s*(卷|册|章|部))/i
    );
    if (m) {
      if (m[2]) return `volume ${Number.parseInt(m[2], 10)}`;
      if (m[3]) return `第${Number.parseInt(m[3], 10)}${m[4]}`;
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
  firstX: number;
  firstY: number;
  moves: Array<{ x: number; y: number; color: StoneColor }>;
  pv: string[];
  comment: string;
  /** Heuristic tag from SGF comments/properties: 'right' | 'wrong' | 'unknown'. */
  hintOutcome: VariationOutcome;
}

export interface ParsedSgfSolveItem {
  id: string;
  fileName: string;
  title: string;
  boardSize: BoardSize;
  stones: Array<{ x: number; y: number; color: StoneColor }>;
  toPlay: StoneColor;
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
  winrate: number;
  scoreLead: number;
  winrateDrop: number;
  scoreDrop: number;
  /** KataGo neural-net raw policy prior (0..1) — primary signal for intuitive vs blind-spot difficulty. */
  prior?: number;
  outcome: VariationOutcome;
  annotation: MoveAnnotationTag;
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

export interface ParsedSgfCollectionResult {
  collectionTitle?: string;
  collectionDescription?: string;
  items: ParsedSgfSolveItem[];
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
    const items: ParsedSgfSolveItem[] = [];
    for (let i = 0; i < topBlocks.length; i += 1) {
      const sub = parseSgfCollectionText(
        `${cleanFileTitle(fileName)}_${String(i + 1).padStart(3, '0')}.sgf`,
        topBlocks[i],
        `${idPrefix}-${i + 1}`
      );
      items.push(...sub.items);
    }
    return {
      collectionTitle: cleanFileTitle(fileName),
      items,
    };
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
    for (let idx = 0; idx < childBlocks.length; idx += 1) {
      const child = childBlocks[idx].trim();
      // Inject FF[4]GM[1]CA[UTF-8]SZ[..] into each standalone child problem so parseSgf parses it cleanly
      const childInner = child.slice(1, -1).trim();
      if (!childInner.startsWith(';')) continue;
      const hasSz = /(?:^|[;\s\]])SZ\[/.test(childInner);
      const hasPl = /(?:^|[;\s\]])PL\[/.test(childInner);
      const prefixProps =
        `FF[4]GM[1]CA[UTF-8]` +
        (hasSz ? '' : `SZ[${boardSize}]`) +
        (hasPl ? '' : `PL[${defaultPl}]`);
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
        items.push(parsedItem);
      } catch {
        // Skip malformed non-problem comment nodes inside a book tree
      }
    }

    if (items.length > 0) {
      return {
        collectionTitle,
        collectionDescription,
        items,
      };
    }
  }

  // Case 3: Standard single-problem SGF
  return {
    items: [parseUnansweredSgfItem(fileName, singleBlock, idPrefix)],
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

function inferOriginalBranchOutcome(
  comment: string,
  extraProps: Record<string, string[]> | undefined,
  isFirstBranch: boolean
): VariationOutcome {
  const lower = comment.toLowerCase();
  const hasExplicitRight =
    /正解图|正解|正确|正着|妙手/.test(comment) ||
    /\b(right|correct|solved|solution|best)\b/.test(lower) ||
    Boolean(extraProps?.TE || extraProps?.IT);
  const hasExplicitWrong =
    /失败图|失败|错解|错误|不行|恶手|坏着/.test(comment) ||
    /\b(wrong|fail|failure|incorrect|mistake|bad)\b/.test(lower) ||
    Boolean(extraProps?.BM);
  const isVariationOnly = /变化图|参考图|变化/.test(comment) || /\bvariation\b/.test(lower);

  // If a branch explicitly declares itself 正解图/正解/RIGHT even while explaining opponent's mistake
  // (e.g. "正解：白若错误则黑活"), explicit right header wins unless explicit failure title leads!
  if (hasExplicitRight && !/^(?:失败|错解|错误|wrong|fail)/i.test(comment.trim())) {
    return 'right';
  }
  if (hasExplicitWrong) {
    return 'wrong';
  }
  if (isVariationOnly) {
    return 'unknown';
  }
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

  function collect(
    nodeId: string,
    moves: Array<{ x: number; y: number; color: StoneColor }>,
    pv: string[],
    comments: string[],
    lastProps: Record<string, string[]> | undefined,
    depth: number
  ) {
    if (branches.length >= MAX_BRANCHES) return;
    const node = tree.nodes[nodeId];
    if (!node) return;

    const nextMoves = [...moves];
    const nextPv = [...pv];
    const nextComments = [...comments];
    const nextProps = node.sgfProperties ?? lastProps;

    const nodeName = node.sgfProperties?.N?.[0]?.trim();
    if (nodeName) nextComments.push(nodeName);
    if (node.comment?.trim()) nextComments.push(node.comment.trim());

    if (node.move && node.move.type === 'play') {
      nextMoves.push({ x: node.move.x, y: node.move.y, color: node.move.color });
      nextPv.push(pointToGtp(node.move.x, node.move.y, metadata.boardSize));
    }

    if (node.children.length === 0 || depth >= 20) {
      if (nextMoves.length > 0) {
        const joinedComment = Array.from(new Set(nextComments))
          .join(' · ')
          .slice(0, 180);
        const idx = branches.length;
        branches.push({
          label: nodeName && nodeName.length <= 16 ? nodeName : `#${idx + 1}`,
          firstGtp: nextPv[0],
          firstX: nextMoves[0].x,
          firstY: nextMoves[0].y,
          moves: nextMoves,
          pv: nextPv,
          comment: joinedComment,
          hintOutcome: inferOriginalBranchOutcome(
            joinedComment,
            nextProps,
            idx === 0
          ),
        });
      }
      return;
    }

    // Explore all branches before move 1, and up to 3 sub-variations after move 1
    const maxFanout = nextMoves.length === 0 ? 12 : 3;
    const kids = node.children.slice(0, maxFanout);
    for (const kidId of kids) {
      collect(kidId, nextMoves, nextPv, nextComments, nextProps, depth + 1);
      if (branches.length >= MAX_BRANCHES) break;
    }
  }

  for (const childId of anchor.children.slice(0, 12)) {
    collect(childId, [], [], [], undefined, 0);
    if (branches.length >= MAX_BRANCHES) break;
  }
  return branches;
}

export type ComparisonVerdict = 'match' | 'diff' | 'none';

/**
 * Compares the uploaded SGF's primary original answer first move against KataGo's right candidates.
 */
export function compareOriginalWithKataGo(
  originalBranches: readonly OriginalSgfBranch[] | undefined,
  kataCandidates: readonly AutoSolvedCandidate[]
): {
  verdict: ComparisonVerdict;
  originalPrimary: OriginalSgfBranch | null;
  matchedKataIndex: number;
  originalInKataCandidate: AutoSolvedCandidate | null;
} {
  if (!originalBranches || originalBranches.length === 0 || kataCandidates.length === 0) {
    return {
      verdict: 'none',
      originalPrimary: originalBranches?.[0] ?? null,
      matchedKataIndex: -1,
      originalInKataCandidate: null,
    };
  }
  const origRights = originalBranches.filter((b) => b.hintOutcome === 'right');
  const targets = origRights.length > 0 ? origRights : [originalBranches[0]];
  const primary = targets[0];

  const kataRights = kataCandidates.filter((c) => c.outcome === 'right');
  const hitIdx = kataRights.findIndex((kc) =>
    targets.some((ob) => ob.firstX === kc.x && ob.firstY === kc.y)
  );
  if (hitIdx >= 0) {
    return {
      verdict: 'match',
      originalPrimary: primary,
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
    originalPrimary: primary,
    matchedKataIndex: -1,
    originalInKataCandidate: foundAnywhere,
  };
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
  const parsed = parseSgf(cleaned);
  const { tree, metadata } = parsed;
  const root = tree.nodes[tree.rootNodeId];
  let anchor = root;
  let anchorPos = getNodePosition(tree, anchor.id, {
    allowResumeAfterPasses: true,
  });
  let stones = extractStonesFromPosition(anchorPos);

  // Support classical Chinese SGFs (e.g. MultiGo 官子谱) where root is header-only
  // and child node(s) hold AB/AW setup stones before the solution branches begin!
  while (stones.length === 0 && anchor.children.length === 1) {
    const next = tree.nodes[anchor.children[0]];
    if (!next || next.move) break;
    anchor = next;
    anchorPos = getNodePosition(tree, anchor.id, {
      allowResumeAfterPasses: true,
    });
    stones = extractStonesFromPosition(anchorPos);
  }

  let toPlay: StoneColor = anchor.toPlay ?? root.toPlay ?? anchorPos.toPlay ?? 'B';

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
        // Classical Chinese SGF books (e.g. 官子谱) frequently leave a stale default `PL[B]`
        // header even when move 1 is `;W[rh]`. Prefer the primary right branch's first move color!
        const primaryBranch =
          extracted.find((b) => b.hintOutcome === 'right') ?? extracted[0];
        if (primaryBranch.moves[0]?.color) {
          toPlay = primaryBranch.moves[0].color;
        }
      }
    } else if (!anchor.toPlay && !root.toPlay && anchor.children.length > 0) {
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
    comment: root.comment?.trim() ?? '',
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

/**
 * Classifies KataGo's top candidate moves into structured 正解 (`right`) and 错解 (`wrong`) candidates.
 * - #1 move is always marked `right` (`best_move`).
 * - Secondary move within <= 3.0% winrate drop AND <= 1.5 pt score drop is also marked `right` (`good_move`).
 * - Secondary moves dropping > 3.0% winrate or > 1.5 pts are marked `wrong` (`bad_move`).
 */
export function extractCandidatesFromKataGo(
  boardSize: BoardSize,
  stones: ReadonlyArray<{ x: number; y: number; color: StoneColor }>,
  toPlay: StoneColor,
  bestMoves: readonly LivePositionBestMove[],
  maxPlies = 18
): AutoSolvedCandidate[] {
  if (bestMoves.length === 0) return [];

  // Re-order by exact local expected points (`scoreLead`) first (tie-breaking within 0.3 pts by winrate),
  // while NEVER allowing an unverified 1-5 visit MCTS hallucination to outrank deeply-verified moves!
  const maxVisits = bestMoves.reduce(
    (best, m) => (typeof m.visits === 'number' && m.visits > best ? m.visits : best),
    0
  );
  const minVerifiedVisits = maxVisits > 0 ? Math.max(12, Math.floor(maxVisits * 0.08)) : 0;
  const orderedMoves = [...bestMoves].sort((a, b) => {
    if (minVerifiedVisits > 0) {
      const aOk = (a.visits ?? maxVisits) >= minVerifiedVisits ? 0 : 1;
      const bOk = (b.visits ?? maxVisits) >= minVerifiedVisits ? 0 : 1;
      if (aOk !== bOk) return aOk - bOk;
    }
    const bucketDiff = Math.round(b.scoreLead / 0.3) - Math.round(a.scoreLead / 0.3);
    if (bucketDiff !== 0) return bucketDiff;
    if (b.scoreLead !== a.scoreLead) return b.scoreLead - a.scoreLead;
    return b.winrate - a.winrate;
  });

  const top = orderedMoves[0];
  const seen = new Set<string>();
  const out: AutoSolvedCandidate[] = [];

  for (let i = 0; i < orderedMoves.length; i += 1) {
    const m = orderedMoves[i];
    const coordKey = `${m.x},${m.y}`;
    if (seen.has(coordKey)) continue;
    seen.add(coordKey);

    const pvList = m.pv && m.pv.length > 0 ? m.pv : [m.gtp];
    const moves = validatePvMoves(boardSize, stones, toPlay, pvList, maxPlies);
    if (moves.length === 0) continue;

    const winrateDrop = Math.max(0, Number((top.winrate - m.winrate).toFixed(1)));
    const scoreDrop = Math.max(
      0,
      Number((top.scoreLead - m.scoreLead).toFixed(1))
    );

    const isTop = out.length === 0;
    const isVerified =
      minVerifiedVisits === 0 || (m.visits ?? maxVisits) >= minVerifiedVisits;
    // On a local tsumego/yose board, scoreDrop <= 1.0 pt is genuinely co-optimal ONLY for search-verified moves.
    const isAlsoGood =
      !isTop && isVerified && scoreDrop <= 1.0 && winrateDrop <= 10.0;
    const outcome: VariationOutcome = isTop || isAlsoGood ? 'right' : 'wrong';
    const annotation: MoveAnnotationTag = isTop
      ? 'best'
      : isAlsoGood
        ? 'good'
        : 'bad';

    const extraMoves: Array<Array<{ x: number; y: number; color: StoneColor }>> = [];
    const extraPvs: string[][] = [];
    if (Array.isArray(m.extraPvs)) {
      for (const epv of m.extraPvs) {
        const validated = validatePvMoves(boardSize, stones, toPlay, epv, maxPlies);
        if (validated.length >= 2) {
          extraMoves.push(validated);
          extraPvs.push(validated.map((_, idx) => epv[idx] ?? ''));
        }
      }
    }

    out.push({
      id: `cand-${i}-${m.gtp}`,
      gtp: m.gtp,
      x: m.x,
      y: m.y,
      winrate: m.winrate,
      scoreLead: m.scoreLead,
      winrateDrop,
      scoreDrop,
      ...(typeof m.prior === 'number' && Number.isFinite(m.prior)
        ? { prior: m.prior }
        : {}),
      outcome,
      annotation,
      pv: moves.map((_, idx) => pvList[idx] ?? ''),
      moves,
      ...(extraPvs.length > 0 ? { extraPvs, extraMoves } : {}),
      ...(m.deepRefuted ? { deepRefuted: true } : {}),
    });
  }

  return out;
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
    (w) => (typeof w.prior === 'number' ? w.prior >= 0.1 : w.scoreDrop >= 6)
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

/**
 * Builds a complete `AuthorDraftPuzzle` (with `rightMoves`, `wrongMoves`, and unified `moves` tree)
 * from a parsed SGF item + teacher-reviewed KataGo candidates + metadata tags.
 */
export function buildDraftFromSolvedCandidates(params: {
  item: ParsedSgfSolveItem;
  candidates: readonly AutoSolvedCandidate[];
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
  };
  locale?: 'zh' | 'en' | 'de';
}): AuthorDraftPuzzle {
  const {
    item,
    candidates,
    kataResult,
    levels,
    stage,
    topics,
    locale = 'zh',
  } = params;
  const activeLevels: PuzzleLevel[] =
    levels.length > 0 ? [...levels] : ['beginner'];
  const activeTopics: PuzzleTopic[] =
    topics.length > 0 ? [...topics] : ['死活'];

  const rightMoves: PuzzleAnswer[] = [];
  const wrongMoves: PuzzleAnswer[] = [];

  candidates.forEach((c, idx) => {
    const label = String.fromCharCode(65 + idx);
    const note =
      c.outcome === 'right'
        ? idx === 0
          ? `正解 ${label}（胜率 ${c.winrate.toFixed(1)}%，目数 ${c.scoreLead >= 0 ? '+' : ''}${c.scoreLead.toFixed(1)}）`
          : `同样可行 ${label}（胜率 ${c.winrate.toFixed(1)}%，仅差 ${c.scoreDrop.toFixed(1)} 目）`
        : `常见错解 ${label}（胜率 ${c.winrate.toFixed(1)}%，亏 ${c.scoreDrop.toFixed(1)} 目）`;

    const ans: PuzzleAnswer = {
      x: c.x,
      y: c.y,
      gtp: c.gtp,
      pv: c.pv.filter(Boolean),
      winrate: Number(c.winrate.toFixed(1)),
      scoreLead: c.scoreLead,
      scoreDrop: c.scoreDrop,
      note,
    };

    if (c.outcome === 'right') rightMoves.push(ans);
    else wrongMoves.push(ans);
  });

  let moves = buildUnifiedMoveTree({
    boardSize: item.boardSize,
    toPlay: item.toPlay,
    rightMoves,
    wrongMoves,
  });

  // Merge any additional opponent resistance branches (from expandTree) into the unified tree
  for (const c of candidates) {
    if (!c.extraMoves || c.extraMoves.length === 0) continue;
    for (const seq of c.extraMoves) {
      moves = mergeSequenceIntoTree(
        moves,
        seq.map((m) => ({ type: 'play' as const, x: m.x, y: m.y, color: m.color })),
        {
          outcome: c.outcome,
          annotation: c.annotation,
          source: 'ai',
          comment:
            c.outcome === 'right'
              ? `正解变化图（对手另一路抵抗 ${c.gtp}）`
              : `错解反击变化图`,
        }
      );
    }
  }

  const allExtraPts = candidates.flatMap((c) =>
    c.moves.map((m) => ({ x: m.x, y: m.y }))
  );
  const focusBox =
    params.customFocusBox ??
    computeAutoFocusBox(item.boardSize, item.stones, allExtraPts);

  const turnLabel =
    item.toPlay === 'B'
      ? locale === 'de'
        ? 'Schwarz am Zug'
        : locale === 'en'
          ? 'Black to play'
          : '黑先'
      : locale === 'de'
        ? 'Weiß am Zug'
        : locale === 'en'
          ? 'White to play'
          : '白先';

  const defaultObjective =
    params.objective?.trim() ||
    item.comment ||
    (locale === 'de'
      ? `${turnLabel}: Finde den besten Zug.`
      : locale === 'en'
        ? `${turnLabel}: Find the best move.`
        : `${turnLabel}：请找出最佳一手。`);

  const top = candidates[0];
  const aiSummary = top
    ? kataResult
      ? `正解 ${top.gtp}（${kataResult.engine.toUpperCase()} ${kataResult.visits}v，先手胜率 ${top.winrate.toFixed(1)}%，目数 ${top.scoreLead >= 0 ? '+' : ''}${top.scoreLead.toFixed(1)}）`
      : `正解 ${top.gtp}（先手胜率 ${top.winrate.toFixed(1)}%，目数 ${top.scoreLead >= 0 ? '+' : ''}${top.scoreLead.toFixed(1)}）`
    : undefined;

  const deterministicId = params.collection
    ? `book-${slugifyCollectionId(params.collection.id)}-${String(params.collection.index).padStart(4, '0')}`
    : `sgfsolve-${item.id}`;

  return {
    id: deterministicId,
    title: params.title?.trim() || item.title,
    kind: 'puzzle',
    boardSize: item.boardSize,
    stones: item.stones,
    toPlay: item.toPlay,
    objective: defaultObjective,
    rightMoves,
    wrongMoves,
    moves,
    aiSummary,
    explanation: aiSummary,
    focusBox,
    scoreLead: top?.scoreLead,
    ownershipMap: kataResult?.ownershipMap ?? undefined,
    level: activeLevels[0],
    levels: activeLevels,
    stage,
    topic: activeTopics,
    aiHighlight: [],
    sourceGame: item.fileName,
    sourceCategory: 'teacher',
    poolSection: 'classical',
    ...(params.collection
      ? {
          collectionId: params.collection.id,
          collectionTitle: params.collection.title,
          ...(params.collection.author?.trim()
            ? { collectionAuthor: params.collection.author.trim() }
            : {}),
          collectionIndex: params.collection.index,
        }
      : {}),
    status: 'ready',
  };
}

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
  locale?: 'zh' | 'en' | 'de';
}): TsumegoCollectionExport {
  const { meta, items, onlySolved = false, locale = 'zh' } = params;
  const colId = slugifyCollectionId(meta.id || meta.title);
  const colTitle = meta.title.trim() || colId;

  const filtered = onlySolved
    ? items.filter((it) => it.candidates.length > 0)
    : items;

  const problems: TsumegoCollectionProblemEntry[] = filtered.map((it, idx) => {
    const seq = idx + 1;
    const padded = String(seq).padStart(3, '0');
    const isSolved = it.candidates.length > 0;

    const rightMoves: PuzzleAnswer[] = [];
    const wrongMoves: PuzzleAnswer[] = [];
    it.candidates.forEach((c, cIdx) => {
      const label = String.fromCharCode(65 + cIdx);
      const replyGtp = c.pv[1];
      const note =
        c.outcome === 'right'
          ? cIdx === 0
            ? `正解 ${label}（胜率 ${c.winrate.toFixed(1)}%，目数 ${c.scoreLead >= 0 ? '+' : ''}${c.scoreLead.toFixed(1)}）`
            : `同样可行 ${label}（胜率 ${c.winrate.toFixed(1)}%，仅差 ${c.scoreDrop.toFixed(1)} 目）`
          : replyGtp
            ? `错解 ${label}：下 ${c.gtp} 会遭对手反击 ${replyGtp}（亏 ${c.scoreDrop.toFixed(1)} 目${c.deepRefuted ? '，精算反击图' : ''}）`
            : `常见错解 ${label}（胜率 ${c.winrate.toFixed(1)}%，亏 ${c.scoreDrop.toFixed(1)} 目）`;

      const ans: PuzzleAnswer = {
        x: c.x,
        y: c.y,
        gtp: c.gtp,
        pv: c.pv.filter(Boolean),
        winrate: Number(c.winrate.toFixed(1)),
        scoreLead: c.scoreLead,
        scoreDrop: c.scoreDrop,
        note,
      };
      if (c.outcome === 'right') rightMoves.push(ans);
      else wrongMoves.push(ans);
    });

    let moves = isSolved
      ? buildUnifiedMoveTree({
          boardSize: it.parsed.boardSize,
          toPlay: it.parsed.toPlay,
          rightMoves,
          wrongMoves,
        })
      : [];

    if (isSolved) {
      for (const c of it.candidates) {
        if (!c.extraMoves || c.extraMoves.length === 0) continue;
        for (const seqMoves of c.extraMoves) {
          moves = mergeSequenceIntoTree(
            moves,
            seqMoves.map((m) => ({
              type: 'play' as const,
              x: m.x,
              y: m.y,
              color: m.color,
            })),
            {
              outcome: c.outcome,
              annotation: c.annotation,
              source: 'ai',
              comment:
                c.outcome === 'right'
                  ? `正解变化图（对手另一路抵抗）`
                  : `错解反击变化图`,
            }
          );
        }
      }
    }

    const extraPts = it.candidates.flatMap((c) =>
      c.moves.map((m) => ({ x: m.x, y: m.y }))
    );
    const focusBox =
      it.customFocusBox ??
      computeAutoFocusBox(it.parsed.boardSize, it.parsed.stones, extraPts);

    const turnLabel =
      it.parsed.toPlay === 'B'
        ? locale === 'de'
          ? 'Schwarz am Zug'
          : locale === 'en'
            ? 'Black to play'
            : '黑先'
        : locale === 'de'
          ? 'Weiß am Zug'
          : locale === 'en'
            ? 'White to play'
            : '白先';

    // Lean published export (`onlySolved === true`) omits redundant candidates/rawSgf/fileName/engine (~75% smaller!).
    // Progress export (`onlySolved === false`) keeps compact `candidates` + `engine` so admin can resume later.
    return {
      index: seq,
      id: `${colId}-${padded}`,
      ...(!onlySolved ? { fileName: it.parsed.fileName } : {}),
      title: it.title.trim() || `${colTitle} #${seq}`,
      boardSize: it.parsed.boardSize,
      toPlay: it.parsed.toPlay,
      objective: it.objective.trim() || turnLabel,
      stones: it.parsed.stones.map((s) => ({ x: s.x, y: s.y, color: s.color })),
      ...(focusBox ? { focusBox } : {}),
      levels: it.levels.length > 0 ? [...it.levels] : ['1d-3d'],
      stage: it.stage,
      topics: it.topics.length > 0 ? [...it.topics] : ['死活'],
      status: isSolved ? 'solved' : 'pending',
      moves,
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
            },
          }
        : {}),
      ...(!onlySolved
        ? {
            candidates: it.candidates.map((c) => ({
              ...c,
              pv: [...c.pv],
              moves: c.moves.map((m) => ({ ...m })),
              ...(c.extraPvs ? { extraPvs: c.extraPvs.map((ep) => [...ep]) } : {}),
              ...(c.extraMoves
                ? {
                    extraMoves: c.extraMoves.map((em) =>
                      em.map((m) => ({ ...m }))
                    ),
                  }
                : {}),
            })),
          }
        : {}),
    };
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
      return { difficulty: 'easy', aiRank: '15k' };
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

function sanitizeMovesForFunWithTsumego(
  nodes: readonly VariationMoveNode[],
  pos: ReturnType<typeof createPosition>,
  expectedColor: StoneColor,
  inheritedOutcome: 'right' | 'wrong',
  depth = 0,
  parentComment = ''
): FunWithTsumegoMoveNode[] {
  if (depth >= 40) return [];
  const seen = new Set<string>();
  const out: FunWithTsumegoMoveNode[] = [];
  for (const node of nodes) {
    if (
      node.color !== expectedColor ||
      typeof node.x !== 'number' ||
      typeof node.y !== 'number'
    ) {
      continue;
    }
    const key = `${node.color}:${node.x},${node.y}`;
    if (seen.has(key)) continue;

    let nextPos: ReturnType<typeof createPosition>;
    try {
      nextPos = applyMove(
        pos,
        { type: 'play', x: node.x, y: node.y, color: node.color },
        { allowResumeAfterPasses: true }
      );
    } catch {
      continue;
    }
    seen.add(key);

    const branchOutcome: 'right' | 'wrong' =
      node.outcome === 'right' || node.outcome === 'wrong'
        ? node.outcome
        : inheritedOutcome;
    const trimmedComment = node.comment?.trim() ?? '';
    const keepHere =
      Boolean(trimmedComment) &&
      trimmedComment !== parentComment &&
      (depth === 0 || (node.children?.length ?? 0) === 0);
    const nextParentComment = keepHere ? trimmedComment : parentComment;
    const children = sanitizeMovesForFunWithTsumego(
      node.children ?? [],
      nextPos,
      opposite(node.color),
      branchOutcome,
      depth + 1,
      nextParentComment
    );

    out.push({
      color: node.color,
      x: node.x,
      y: node.y,
      outcome: branchOutcome,
      ...(keepHere ? { comment: trimmedComment } : {}),
      children,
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

    const moves = sanitizeMovesForFunWithTsumego(
      prob.moves,
      startPos,
      prob.toPlay,
      'right',
      0
    );
    if (moves.length === 0 || !hasWinningMoveNode(moves)) {
      skipped += 1;
      continue;
    }

    let id = prob.id?.trim() || `${exported.collection.id}-${String(i + 1).padStart(3, '0')}`;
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
      unlistedMoves: 'wrong',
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

/**
 * Reconstructs `AutoSolvedCandidate[]` directly from a persisted `VariationMoveNode[]` tree
 * so re-importing a native Fun with Tsumego JSON pack (`[...]`) or lean published JSON
 * restores ALL solved candidates & variations losslessly instead of dropping them!
 */
export function reconstructCandidatesFromMoveTree(
  boardSize: BoardSize,
  rootMoves: readonly VariationMoveNode[]
): AutoSolvedCandidate[] {
  const out: AutoSolvedCandidate[] = [];

  function extractLine(
    node: VariationMoveNode,
    maxPlies = 20
  ): Array<{ x: number; y: number; color: StoneColor }> {
    const seq: Array<{ x: number; y: number; color: StoneColor }> = [];
    let cur: VariationMoveNode | undefined = node;
    while (cur && seq.length < maxPlies) {
      if (typeof cur.x === 'number' && typeof cur.y === 'number') {
        seq.push({ x: cur.x, y: cur.y, color: cur.color });
      }
      cur = cur.children?.[0];
    }
    return seq;
  }

  rootMoves.forEach((node, idx) => {
    if (typeof node.x !== 'number' || typeof node.y !== 'number') return;
    const primaryMoves = extractLine(node);
    if (primaryMoves.length === 0) return;

    const pv = primaryMoves.map((m) => pointToGtp(m.x, m.y, boardSize));
    const outcome: VariationOutcome =
      node.outcome === 'wrong' ? 'wrong' : 'right';
    const isRight = outcome === 'right';

    const extraMoves: Array<Array<{ x: number; y: number; color: StoneColor }>> =
      [];
    const extraPvs: string[][] = [];
    if (node.children && node.children.length > 1) {
      for (const altChild of node.children.slice(1, 3)) {
        const tail = extractLine(altChild, 19);
        if (tail.length > 0) {
          const full = [primaryMoves[0], ...tail];
          extraMoves.push(full);
          extraPvs.push(full.map((m) => pointToGtp(m.x, m.y, boardSize)));
        }
      }
    }

    out.push({
      id: `rebuilt-${idx}-${pv[0]}`,
      gtp: pv[0],
      x: node.x,
      y: node.y,
      winrate: isRight ? 95.0 : 10.0,
      scoreLead: isRight ? 5.0 : -8.0,
      winrateDrop: isRight ? 0 : 85.0,
      scoreDrop: isRight ? 0 : 13.0,
      outcome,
      annotation: isRight ? (idx === 0 ? 'best' : 'good') : 'bad',
      pv,
      moves: primaryMoves,
      ...(extraPvs.length > 0 ? { extraPvs, extraMoves } : {}),
    });
  });

  // Ensure right candidates appear first
  out.sort((a, b) => {
    if (a.outcome === 'right' && b.outcome !== 'right') return -1;
    if (a.outcome !== 'right' && b.outcome === 'right') return 1;
    return 0;
  });

  return out;
}

/**
 * Parses either a `fun-with-tsumego-collection` progress JSON OR a native Fun with Tsumego
 * canonical JSON puzzle array (`[...]`) so admins can resume or re-edit any exported collection.
 */
export function parseCollectionExportJson(rawText: string): {
  meta: CollectionMetaInput;
  problems: TsumegoCollectionProblemEntry[];
} {
  const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/, ''));

  // Support re-importing native Fun with Tsumego canonical JSON array `[...]`!
  if (Array.isArray(parsed)) {
    const first = parsed[0] as Record<string, unknown> | undefined;
    const sourceTitle =
      typeof first?.source === 'string' && first.source.trim()
        ? first.source.trim()
        : 'Imported Tsumego Pack';
    const meta: CollectionMetaInput = {
      id: slugifyCollectionId(sourceTitle),
      title: sourceTitle,
      author: '',
      description: '',
      licenseScope: 'external_non_original',
    };
    const problems: TsumegoCollectionProblemEntry[] = [];
    for (const rawEntry of parsed) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        continue;
      }
      const p = rawEntry as Record<string, unknown>;
      const boardSize: BoardSize =
        p.boardSize === 9 || p.boardSize === 13 || p.boardSize === 19
          ? p.boardSize
          : 19;
      const toPlay: StoneColor = p.playerToMove === 'W' ? 'W' : 'B';
      const stones: Array<{ x: number; y: number; color: StoneColor }> = [];
      if (Array.isArray(p.blackStones)) {
        for (const pt of p.blackStones) {
          if (
            Array.isArray(pt) &&
            pt.length === 2 &&
            typeof pt[0] === 'number' &&
            typeof pt[1] === 'number'
          ) {
            stones.push({ x: pt[0], y: pt[1], color: 'B' });
          }
        }
      }
      if (Array.isArray(p.whiteStones)) {
        for (const pt of p.whiteStones) {
          if (
            Array.isArray(pt) &&
            pt.length === 2 &&
            typeof pt[0] === 'number' &&
            typeof pt[1] === 'number'
          ) {
            stones.push({ x: pt[0], y: pt[1], color: 'W' });
          }
        }
      }
      const moves = Array.isArray(p.moves)
        ? (p.moves as VariationMoveNode[])
        : [];
      const candidates =
        moves.length > 0
          ? reconstructCandidatesFromMoveTree(boardSize, moves)
          : [];
      const lvl = mapTsumegoRankToPuzzleLevel(p.aiRank, p.difficulty);
      problems.push({
        index: problems.length + 1,
        id:
          typeof p.id === 'string' && p.id.trim()
            ? p.id.trim()
            : `${meta.id}-${problems.length + 1}`,
        fileName: `${String(problems.length + 1).padStart(3, '0')}.sgf`,
        title:
          typeof p.title === 'string' && p.title.trim()
            ? p.title.trim()
            : `${meta.title} #${problems.length + 1}`,
        boardSize,
        toPlay,
        objective: typeof p.comment === 'string' ? p.comment : '',
        stones,
        levels: [lvl],
        stage: '中盘',
        topics: ['死活'],
        status: candidates.length > 0 ? 'solved' : 'pending',
        moves,
        ...(candidates.length > 0 ? { candidates } : {}),
      });
    }
    return { meta, problems };
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid collection JSON: expected a root object or puzzle array.');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== 'fun-with-tsumego-collection' || !Array.isArray(obj.problems)) {
    throw new Error(
      'Unsupported JSON format: expected a Fun with Tsumego puzzle array or Academy progress JSON.'
    );
  }
  const col = (obj.collection as Record<string, unknown> | undefined) ?? {};
  const licenseScope: CollectionLicenseScope =
    obj.licenseScope === 'external_non_original'
      ? 'external_non_original'
      : 'public_domain_classical';

  const meta: CollectionMetaInput = {
    id: typeof col.id === 'string' && col.id.trim() ? col.id.trim() : 'collection',
    title:
      typeof col.title === 'string' && col.title.trim()
        ? col.title.trim()
        : 'Untitled Collection',
    author: typeof col.author === 'string' ? col.author.trim() : '',
    description:
      typeof col.description === 'string' ? col.description.trim() : '',
    licenseScope,
  };

  const problems: TsumegoCollectionProblemEntry[] = [];
  for (const rawEntry of obj.problems) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      continue;
    }
    const p = rawEntry as Record<string, unknown>;
    const boardSize =
      p.boardSize === 9 || p.boardSize === 13 || p.boardSize === 19
        ? p.boardSize
        : 19;
    const toPlay: StoneColor = p.toPlay === 'W' ? 'W' : 'B';
    const stones = Array.isArray(p.stones)
      ? p.stones
          .filter(
            (s): s is { x: number; y: number; color: StoneColor } =>
              Boolean(s) &&
              typeof s === 'object' &&
              typeof (s as { x?: unknown }).x === 'number' &&
              typeof (s as { y?: unknown }).y === 'number' &&
              ((s as { color?: unknown }).color === 'B' ||
                (s as { color?: unknown }).color === 'W')
          )
          .map((s) => ({ x: s.x, y: s.y, color: s.color }))
      : [];

    const parsedMoves = Array.isArray(p.moves)
      ? (p.moves as VariationMoveNode[])
      : [];
    const rawCandidates: AutoSolvedCandidate[] = Array.isArray(p.candidates)
      ? (p.candidates as AutoSolvedCandidate[])
      : [];
    const candidates: AutoSolvedCandidate[] =
      rawCandidates.length > 0
        ? rawCandidates
        : parsedMoves.length > 0
          ? reconstructCandidatesFromMoveTree(boardSize, parsedMoves)
          : [];

    problems.push({
      index: typeof p.index === 'number' ? p.index : problems.length + 1,
      id: typeof p.id === 'string' ? p.id : `${meta.id}-${problems.length + 1}`,
      fileName:
        typeof p.fileName === 'string'
          ? p.fileName
          : `${String(problems.length + 1).padStart(3, '0')}.sgf`,
      title:
        typeof p.title === 'string' && p.title.trim()
          ? p.title.trim()
          : `${meta.title} #${problems.length + 1}`,
      boardSize,
      toPlay,
      objective: typeof p.objective === 'string' ? p.objective : '',
      stones,
      focusBox:
        p.focusBox && typeof p.focusBox === 'object'
          ? (p.focusBox as FocusBox)
          : undefined,
      levels: Array.isArray(p.levels)
        ? (p.levels as PuzzleLevel[])
        : ['1d-3d'],
      stage:
        p.stage === '布局' || p.stage === '中盘' || p.stage === '收官'
          ? p.stage
          : '中盘',
      topics: Array.isArray(p.topics) ? (p.topics as PuzzleTopic[]) : ['死活'],
      status:
        candidates.length > 0 ||
        (Array.isArray(p.moves) && p.moves.length > 0) ||
        p.status === 'solved'
          ? 'solved'
          : 'pending',
      moves: Array.isArray(p.moves) ? (p.moves as VariationMoveNode[]) : [],
      ...(Array.isArray(p.originalBranches) && p.originalBranches.length > 0
        ? { originalBranches: p.originalBranches as OriginalSgfBranch[] }
        : {}),
      ...(p.engine && typeof p.engine === 'object'
        ? { engine: p.engine as TsumegoCollectionProblemEntry['engine'] }
        : {}),
      ...(candidates.length > 0 ? { candidates } : {}),
    });
  }

  return { meta, problems };
}

function tagLeafOutcomesForSgf(
  nodes: readonly VariationMoveNode[]
): VariationMoveNode[] {
  return nodes.map((n) => {
    const children =
      n.children.length > 0 ? tagLeafOutcomesForSgf(n.children) : [];
    const isLeaf = children.length === 0;
    let comment = n.comment ?? '';
    if (isLeaf) {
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
 * with `TE[1]`/`BM[1]` + `C[RIGHT]`/`C[WRONG]` leaf markers (compatible with Fun with Tsumego,
 * Sabaki, MultiGo, and standard SGF tsumego importers; typically ~200 bytes/problem!).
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
  skippedUnsolved: number;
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

  const { meta, problems } = parseCollectionExportJson(cleaned);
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

  problems.forEach((prob, idx) => {
    const cands = prob.candidates ?? [];
    if (cands.length === 0) {
      skippedUnsolved += 1;
      return;
    }

    const parsedItem: ParsedSgfSolveItem = {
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
    };

    const draft = buildDraftFromSolvedCandidates({
      item: parsedItem,
      candidates: cands,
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
        index: idx + 1,
      },
      locale,
    });

    // Preserve the full original variation tree if the JSON already contained a rich `moves` tree
    if (prob.moves && prob.moves.length > 0) {
      draft.moves = prob.moves;
    }
    drafts.push(draft);
  });

  return {
    collectionId: effectiveId,
    collectionTitle: effectiveTitle,
    collectionAuthor: meta.author,
    totalInFile: problems.length,
    skippedUnsolved,
    drafts,
  };
}

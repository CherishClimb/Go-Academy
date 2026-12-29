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
import { buildUnifiedMoveTree } from './variationTree.ts';
import type { AuthorDraftPuzzle } from '../types/curriculum.ts';
import type {
  FocusBox,
  MoveAnnotationTag,
  PuzzleAnswer,
  PuzzleLevel,
  PuzzleStage,
  PuzzleTopic,
  VariationOutcome,
} from '../types/puzzle.ts';
import type {
  LivePositionBestMove,
  LivePositionCheckResult,
} from '../services/positionCheckService.ts';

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
  outcome: VariationOutcome;
  annotation: MoveAnnotationTag;
  pv: string[];
  /** Validated legal moves (x, y, color) starting from the candidate move. */
  moves: Array<{ x: number; y: number; color: StoneColor }>;
}

function cleanFileTitle(fileName: string): string {
  const base = fileName.replace(/^.*[/\\]/, '').replace(/\.sgf$/i, '').trim();
  return base.replace(/[_-]+/g, ' ').trim() || 'Untitled SGF';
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
  const rootPos = getNodePosition(tree, root.id, {
    allowResumeAfterPasses: true,
  });
  let stones = extractStonesFromPosition(rootPos);
  let toPlay: StoneColor = root.toPlay ?? rootPos.toPlay ?? 'B';

  const allNodes = Object.values(tree.nodes);
  const moveNodes = allNodes.filter((n) => n.id !== root.id && Boolean(n.move));
  const hasBranches = allNodes.some((n) => n.children.length > 1);

  // If root has NO setup stones (AB/AW) and SGF is a single linear sequence,
  // replay to the end so teachers can solve from that final board position.
  if (stones.length === 0 && moveNodes.length > 0 && !hasBranches) {
    let cursor = root;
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
  } else if (!root.toPlay && root.children.length > 0) {
    const firstChild = tree.nodes[root.children[0]];
    if (firstChild?.move?.color) {
      toPlay = firstChild.move.color;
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
  extraPoints: ReadonlyArray<{ x: number; y: number }> = []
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
  const pad = 2;
  const minXClamped = Math.max(0, minX - pad);
  const minYClamped = Math.max(0, minY - pad);
  const maxXClamped = Math.min(boardSize - 1, maxX + pad);
  const maxYClamped = Math.min(boardSize - 1, maxY + pad);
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
  maxPlies = 10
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
  maxPlies = 10
): AutoSolvedCandidate[] {
  if (bestMoves.length === 0) return [];
  const top = bestMoves[0];
  const seen = new Set<string>();
  const out: AutoSolvedCandidate[] = [];

  for (let i = 0; i < bestMoves.length; i += 1) {
    const m = bestMoves[i];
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
    const isAlsoGood = !isTop && winrateDrop <= 3.0 && scoreDrop <= 1.5;
    const outcome: VariationOutcome = isTop || isAlsoGood ? 'right' : 'wrong';
    const annotation: MoveAnnotationTag = isTop
      ? 'best'
      : isAlsoGood
        ? 'good'
        : 'bad';

    out.push({
      id: `cand-${i}-${m.gtp}`,
      gtp: m.gtp,
      x: m.x,
      y: m.y,
      winrate: m.winrate,
      scoreLead: m.scoreLead,
      winrateDrop,
      scoreDrop,
      outcome,
      annotation,
      pv: moves.map((_, idx) => pvList[idx] ?? ''),
      moves,
    });
  }

  return out;
}

/**
 * Builds a complete `AuthorDraftPuzzle` (with `rightMoves`, `wrongMoves`, and unified `moves` tree)
 * from a parsed SGF item + teacher-reviewed KataGo candidates + metadata tags.
 */
export function buildDraftFromSolvedCandidates(params: {
  item: ParsedSgfSolveItem;
  candidates: readonly AutoSolvedCandidate[];
  kataResult: LivePositionCheckResult;
  title?: string;
  objective?: string;
  levels: readonly PuzzleLevel[];
  stage: PuzzleStage;
  topics: readonly PuzzleTopic[];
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

  const moves = buildUnifiedMoveTree({
    boardSize: item.boardSize,
    toPlay: item.toPlay,
    rightMoves,
    wrongMoves,
  });

  const allExtraPts = candidates.flatMap((c) =>
    c.moves.map((m) => ({ x: m.x, y: m.y }))
  );
  const focusBox = computeAutoFocusBox(item.boardSize, item.stones, allExtraPts);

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
    ? `正解 ${top.gtp}（${kataResult.engine.toUpperCase()} ${kataResult.visits}v，先手胜率 ${top.winrate.toFixed(1)}%，目数 ${top.scoreLead >= 0 ? '+' : ''}${top.scoreLead.toFixed(1)}）`
    : undefined;

  return {
    id: `sgfsolve-${item.id}`,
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
    ownershipMap: kataResult.ownershipMap ?? undefined,
    level: activeLevels[0],
    levels: activeLevels,
    stage,
    topic: activeTopics,
    aiHighlight: [],
    sourceGame: item.fileName,
    sourceCategory: 'teacher',
    status: 'ready',
  };
}

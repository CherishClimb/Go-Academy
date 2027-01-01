import { importCandidatePack } from './candidateImport.ts';
import { opposite } from './goEngine.ts';
import { parsePuzzlePack } from './packExport.ts';
import { resolveOutcomes } from './solvedTree.ts';
import type { AuthorDraftPuzzle, StoneColor } from '../types/curriculum.ts';
import type { PuzzleAnswer, PuzzleSourceCategory, VariationMoveNode } from '../types/puzzle.ts';

const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

export type WarmupDurationSec = 60 | 180 | 300 | 600 | 900 | 1200;
export type WarmupMode = 'rush' | 'set';
export type WarmupSessionKind = 'recap' | 'challenge';
/** Max right moves the student plays per puzzle (0 = full variation/PV). */
export type WarmupMoveDepth = 0 | 1 | 2 | 3 | 4 | 5;
export type WarmupPrizeId =
  | 'gold'
  | 'silver'
  | 'bronze'
  | 'sharpshooter'
  | 'on_fire'
  | 'lightning'
  | 'term_champion'
  | 'speed_star'
  | 'flawless_master'
  | 'challenge_finisher';

export interface WarmupMoveNode {
  color: StoneColor;
  x?: number;
  y?: number;
  pass?: boolean;
  outcome?: 'right' | 'wrong' | 'unknown';
  comment?: string;
  blackWinrate?: number;
  blackScoreLead?: number;
  children: WarmupMoveNode[];
}

export interface WarmupPuzzle {
  id: string;
  title: string;
  boardSize: number;
  toPlay: StoneColor;
  objective: string;
  stones: { x: number; y: number; color: StoneColor }[];
  moves: WarmupMoveNode[];
  unlistedPolicy: 'wrong' | 'uncovered';
  explanation?: string;
  sourceCategory?: PuzzleSourceCategory;
}

export interface WarmupResultEntry {
  studentUid: string;
  displayName: string;
  solvedCount: number;
  attemptedCount: number;
  cleanFirstTryCount: number;
  accuracyPct: number;
  streakBest: number;
  elapsedSec: number;
  totalPuzzles: number;
  missedPuzzleIds: string[];
}

export interface RankedWarmupEntry extends WarmupResultEntry {
  rank: number;
  prizes: WarmupPrizeId[];
}

function parseGtpCoord(
  gtp: string,
  boardSize: number
): { x: number; y: number } | { pass: true } | null {
  const clean = gtp.trim().toUpperCase();
  if (clean === 'PASS' || clean === '') return { pass: true };
  const match = /^([A-HJ-T])([1-9]\d*)$/.exec(clean);
  if (!match) return null;
  const x = GTP_COLS.indexOf(match[1]);
  const y = boardSize - Number(match[2]);
  if (x < 0 || x >= boardSize || y < 0 || y >= boardSize) return null;
  return { x, y };
}

function answerToMoveNode(
  ans: PuzzleAnswer,
  toPlay: StoneColor,
  boardSize: number,
  outcome: 'right' | 'wrong'
): WarmupMoveNode {
  const isPass = 'type' in ans && ans.type === 'pass';
  const rawWr =
    typeof ans.winrate === 'number' && Number.isFinite(ans.winrate)
      ? ans.winrate <= 1
        ? ans.winrate * 100
        : ans.winrate
      : undefined;
  const blackWinrate =
    rawWr !== undefined
      ? toPlay === 'B'
        ? Math.max(0, Math.min(100, rawWr))
        : Math.max(0, Math.min(100, 100 - rawWr))
      : undefined;
  const blackScoreLead =
    typeof ans.scoreLead === 'number' && Number.isFinite(ans.scoreLead)
      ? toPlay === 'B'
        ? ans.scoreLead
        : -ans.scoreLead
      : undefined;
  const node: WarmupMoveNode = isPass
    ? {
        color: toPlay,
        pass: true,
        outcome,
        ...(ans.note ? { comment: ans.note } : {}),
        ...(blackWinrate !== undefined ? { blackWinrate } : {}),
        ...(blackScoreLead !== undefined ? { blackScoreLead } : {}),
        children: [],
      }
    : {
        color: toPlay,
        x: (ans as { x: number; y: number }).x,
        y: (ans as { x: number; y: number }).y,
        outcome,
        ...(ans.note ? { comment: ans.note } : {}),
        ...(blackWinrate !== undefined ? { blackWinrate } : {}),
        ...(blackScoreLead !== undefined ? { blackScoreLead } : {}),
        children: [],
      };

  // For right moves with a KataGo PV, chain the optimal continuation so teachers
  // can choose 1, 2, 3, 4, 5, or Full moves in Class Warm-up.
  if (outcome === 'right' && Array.isArray(ans.pv) && ans.pv.length >= 2) {
    let cursor = node;
    let curColor = opposite(toPlay);
    for (const stepGtp of ans.pv.slice(1, 20)) {
      const pt = parseGtpCoord(stepGtp, boardSize);
      if (!pt) break;
      const child: WarmupMoveNode =
        'pass' in pt
          ? { color: curColor, pass: true, outcome: 'right', children: [] }
          : {
              color: curColor,
              x: pt.x,
              y: pt.y,
              outcome: 'right',
              children: [],
            };
      cursor.children.push(child);
      cursor = child;
      curColor = opposite(curColor);
    }
  }

  // For wrong moves with a KataGo PV, include the opponent's 1st refutation reply so kids see why it failed!
  if (outcome === 'wrong' && Array.isArray(ans.pv) && ans.pv.length >= 2) {
    const reply = parseGtpCoord(ans.pv[1], boardSize);
    if (reply) {
      node.children.push(
        'pass' in reply
          ? { color: opposite(toPlay), pass: true, outcome: 'wrong', children: [] }
          : {
              color: opposite(toPlay),
              x: reply.x,
              y: reply.y,
              outcome: 'wrong',
              children: [],
            }
      );
    }
  }

  return node;
}

/** A confirmed correct move that a student can make: the board has no button for passing. */
const isSolution = (move: WarmupMoveNode) => move.outcome === 'right' && !move.pass;

/**
 * Cuts every line where it stops being confirmed, so that a student always has a correct move to
 * find. After a correct move the line goes on only to a position with a confirmed solution;
 * otherwise the problem is solved there. After a mistake only the confirmed refutation is shown.
 * An unconfirmed move is never played for the opponent.
 */
function cutAtUnconfirmed(move: WarmupMoveNode): WarmupMoveNode {
  if (move.outcome !== 'right' && move.outcome !== 'wrong') return { ...move, children: [] };
  return {
    ...move,
    children: move.children
      .filter((reply) => reply.outcome === 'right' || reply.outcome === 'wrong')
      .map((reply) => {
        const next =
          move.outcome === 'right'
            ? reply.children.some(isSolution)
              ? reply.children
              : []
            : reply.children.filter((n) => n.outcome === 'wrong' && !n.pass);
        return { ...reply, children: next.map(cutAtUnconfirmed) };
      }),
  };
}

/**
 * What a student may be given, whatever source the puzzle comes from. Without a confirmed answer
 * nothing is offered and every move is `unconfirmed`, so nobody is graded on it.
 */
export function prepareForStudents(puzzle: WarmupPuzzle): WarmupPuzzle {
  const moves = resolveOutcomes(puzzle.moves).map(cutAtUnconfirmed);
  return moves.some(isSolution)
    ? { ...puzzle, moves }
    : { ...puzzle, moves: [], unlistedPolicy: 'uncovered' };
}

/** Whether a prepared puzzle can be solved by a student. */
export const isSolvable = (puzzle: WarmupPuzzle): boolean => puzzle.moves.some(isSolution);

/** Only the puzzles that students can solve, ready to play. */
export const toStudentPuzzles = (puzzles: readonly StudentPuzzleSource[]): WarmupPuzzle[] =>
  puzzles.map(fromAcademyPuzzle).filter(isSolvable);

export type MoveVerdict =
  /** Nobody has confirmed this move: show a notice, place no stone, record nothing. */
  | { kind: 'unconfirmed' }
  | { kind: 'wrong'; node: WarmupMoveNode | null }
  | { kind: 'right'; node: WarmupMoveNode };

/** The one rule by which a student's move is judged, wherever puzzles are solved. */
export function judgeStudentMove(
  policy: WarmupPuzzle['unlistedPolicy'],
  options: readonly WarmupMoveNode[],
  x: number,
  y: number
): MoveVerdict {
  const node = options.find((n) => !n.pass && n.x === x && n.y === y) ?? null;
  if (!node) return policy === 'uncovered' ? { kind: 'unconfirmed' } : { kind: 'wrong', node };
  return node.outcome === 'right' || node.outcome === 'wrong'
    ? { kind: node.outcome, node }
    : { kind: 'unconfirmed' };
}

/** Whether a student can solve the puzzle at all. */
export const isPlayable = (puzzle: StudentPuzzleSource): boolean =>
  isSolvable(fromAcademyPuzzle(puzzle));

/** `otherMoves`: a second stored tree that contradicts `moves` until a teacher has chosen one. */
export type StudentPuzzleSource = AuthorDraftPuzzle & { otherMoves?: readonly VariationMoveNode[] };

/**
 * Converts an Academy Pool / Lecture / Author puzzle into the unified WarmupPuzzle runner format.
 * The tree decides, as it does for the teacher. Older documents can hold answer lists that do not
 * belong to it: a right answer found only there is contradicted by the tree and stays
 * unconfirmed, a wrong one follows the rule for unlisted moves.
 */
export function fromAcademyPuzzle(puzzle: StudentPuzzleSource): WarmupPuzzle {
  const cloneNode = (n: WarmupMoveNode): WarmupMoveNode => ({
    color: n.color,
    ...(n.pass ? { pass: true } : { x: n.x, y: n.y }),
    ...(n.outcome ? { outcome: n.outcome } : {}),
    ...(n.comment ? { comment: n.comment } : {}),
    ...(n.blackWinrate !== undefined ? { blackWinrate: n.blackWinrate } : {}),
    ...(n.blackScoreLead !== undefined
      ? { blackScoreLead: n.blackScoreLead }
      : {}),
    children: (n.children ?? []).map(cloneNode),
  });

  const unlistedPolicy = puzzle.unlistedMoves ?? 'wrong';
  const contradictory = (puzzle.otherMoves?.length ?? 0) > 0;
  const moves: WarmupMoveNode[] = contradictory
    ? []
    : resolveOutcomes((puzzle.moves ?? []).map(cloneNode), puzzle.rightMoves, puzzle.wrongMoves);
  const hasTree = moves.length > 0;
  const rootKey = (n: WarmupMoveNode) =>
    n.pass ? `${n.color}:pass` : `${n.color}:${n.x},${n.y}`;
  const seen = new Set(moves.map(rootKey));

  for (const ans of contradictory ? [] : (puzzle.rightMoves ?? [])) {
    const node = answerToMoveNode(ans, puzzle.toPlay, puzzle.boardSize, 'right');
    const k = rootKey(node);
    if (!seen.has(k)) {
      seen.add(k);
      moves.push(hasTree ? { ...node, outcome: 'unknown' } : node);
    }
  }
  const showListedMistakes = !contradictory && !(hasTree && unlistedPolicy === 'uncovered');
  for (const ans of showListedMistakes ? (puzzle.wrongMoves ?? []) : []) {
    const node = answerToMoveNode(ans, puzzle.toPlay, puzzle.boardSize, 'wrong');
    const k = rootKey(node);
    if (!seen.has(k)) {
      seen.add(k);
      moves.push(node);
    }
  }

  return prepareForStudents({
    id: puzzle.id,
    title: puzzle.title,
    boardSize: puzzle.boardSize,
    toPlay: puzzle.toPlay,
    objective: puzzle.objective,
    stones: puzzle.stones.map((s) => ({ x: s.x, y: s.y, color: s.color })),
    moves,
    unlistedPolicy,
    explanation: puzzle.explanation ?? puzzle.aiSummary,
    ...(puzzle.sourceCategory ? { sourceCategory: puzzle.sourceCategory } : {}),
  });
}

function normalizeTreeNode(
  raw: unknown,
  boardSize: number,
  path: string
): WarmupMoveNode {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${path}: expected move object`);
  }
  const obj = raw as Record<string, unknown>;
  const color: StoneColor = obj.color === 'W' ? 'W' : 'B';
  const pass = Boolean(obj.pass);
  const outcome =
    obj.outcome === 'right' ||
    obj.outcome === 'wrong' ||
    obj.outcome === 'unknown'
      ? obj.outcome
      : undefined;
  const comment = typeof obj.comment === 'string' ? obj.comment : undefined;
  const childrenRaw = Array.isArray(obj.children) ? obj.children : [];
  const children = childrenRaw.map((child, idx) =>
    normalizeTreeNode(child, boardSize, `${path}.children[${idx}]`)
  );

  if (pass) {
    return { color, pass: true, outcome, comment, children };
  }
  if (
    typeof obj.x !== 'number' ||
    typeof obj.y !== 'number' ||
    !Number.isInteger(obj.x) ||
    !Number.isInteger(obj.y) ||
    obj.x < 0 ||
    obj.x >= boardSize ||
    obj.y < 0 ||
    obj.y >= boardSize
  ) {
    throw new Error(`${path}: invalid move coordinates`);
  }
  return { color, x: obj.x, y: obj.y, outcome, comment, children };
}

function parseTreeFormatArray(entries: unknown[]): WarmupPuzzle[] {
  return entries.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`puzzles[${idx}]: expected object`);
    }
    const obj = entry as Record<string, unknown>;
    const boardSize =
      typeof obj.boardSize === 'number' &&
      Number.isInteger(obj.boardSize) &&
      obj.boardSize >= 2 &&
      obj.boardSize <= 19
        ? obj.boardSize
        : 0;
    if (!boardSize) {
      throw new Error(`puzzles[${idx}].boardSize: expected integer 2..19`);
    }
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim()
        : `upload-${idx + 1}`;
    const title =
      typeof obj.title === 'string' && obj.title.trim()
        ? obj.title.trim()
        : `Problem #${idx + 1}`;
    const toPlay: StoneColor =
      obj.playerToMove === 'W' || obj.toPlay === 'W' ? 'W' : 'B';
    const objective =
      typeof obj.comment === 'string' && obj.comment.trim()
        ? obj.comment.trim()
        : typeof obj.objective === 'string' && obj.objective.trim()
          ? obj.objective.trim()
          : toPlay === 'B'
            ? 'Black to play'
            : 'White to play';

    const stones: { x: number; y: number; color: StoneColor }[] = [];
    if (Array.isArray(obj.blackStones)) {
      for (const pt of obj.blackStones) {
        if (Array.isArray(pt) && pt.length === 2) {
          stones.push({ x: Number(pt[0]), y: Number(pt[1]), color: 'B' });
        }
      }
    }
    if (Array.isArray(obj.whiteStones)) {
      for (const pt of obj.whiteStones) {
        if (Array.isArray(pt) && pt.length === 2) {
          stones.push({ x: Number(pt[0]), y: Number(pt[1]), color: 'W' });
        }
      }
    }
    if (stones.length === 0 && Array.isArray(obj.stones)) {
      for (const s of obj.stones) {
        if (s && typeof s === 'object') {
          const sr = s as Record<string, unknown>;
          stones.push({
            x: Number(sr.x),
            y: Number(sr.y),
            color: sr.color === 'W' ? 'W' : 'B',
          });
        }
      }
    }

    if (!Array.isArray(obj.moves) || obj.moves.length === 0) {
      throw new Error(`puzzles[${idx}].moves: expected non-empty move tree`);
    }
    const moves = obj.moves.map((m, mIdx) =>
      normalizeTreeNode(m, boardSize, `puzzles[${idx}].moves[${mIdx}]`)
    );

    const unlistedPolicy =
      obj.unlistedMoves === 'uncovered' ? 'uncovered' : 'wrong';

    return {
      id,
      title,
      boardSize,
      toPlay,
      objective,
      stones,
      moves,
      unlistedPolicy,
    };
  });
}

/**
 * Parses teacher-uploaded proprietary problem-set JSON:
 * 1) Academy PuzzlePack (`puzzles_ready.json` / `drafts.json`)
 * 2) Raw KataGo candidate arrays (`candidates.json`)
 * 3) Tree-format JSON arrays (`blackStones`, `whiteStones`, `moves[]`)
 */
export function parseUploadedWarmupJson(rawJson: string): { puzzles: WarmupPuzzle[]; skipped: number } {
  const all = readUploadedWarmupJson(rawJson);
  const puzzles = all.map(prepareForStudents).filter(isSolvable);
  if (puzzles.length === 0) throw new Error('No problem in this file has a confirmed answer.');
  return { puzzles, skipped: all.length - puzzles.length };
}

function readUploadedWarmupJson(rawJson: string): WarmupPuzzle[] {
  const clean = rawJson.replace(/^\uFEFF/, '');
  const parsed: unknown = JSON.parse(clean);

  // 1) Try standard Academy PuzzlePack
  try {
    return parsePuzzlePack(clean).puzzles.map(fromAcademyPuzzle);
  } catch {
    // Try next format
  }

  // 2) Try tree-format array (e.g. [{ blackStones, whiteStones, moves }])
  const candidateArray = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { puzzles?: unknown }).puzzles)
      ? (parsed as { puzzles: unknown[] }).puzzles
      : null;

  if (
    candidateArray &&
    candidateArray.length > 0 &&
    candidateArray[0] &&
    typeof candidateArray[0] === 'object' &&
    Array.isArray((candidateArray[0] as Record<string, unknown>).moves)
  ) {
    return parseTreeFormatArray(candidateArray);
  }

  // 3) Fallback: raw Colab candidate array
  const imported = importCandidatePack(parsed);
  return imported.puzzles.map(fromAcademyPuzzle);
}

/**
 * Ranks class recap / Term Grand Challenge results by total puzzles solved first,
 * then clean first-try solves, then accuracy %, then fastest elapsed time (Claude P0-1).
 */
export function rankWarmupResults(
  entries: readonly WarmupResultEntry[],
  durationSec: number,
  sessionKind: WarmupSessionKind = 'recap'
): RankedWarmupEntry[] {
  const sorted = [...entries].sort((a, b) => {
    if (b.solvedCount !== a.solvedCount) return b.solvedCount - a.solvedCount;
    if (b.cleanFirstTryCount !== a.cleanFirstTryCount) {
      return b.cleanFirstTryCount - a.cleanFirstTryCount;
    }
    if (b.accuracyPct !== a.accuracyPct) return b.accuracyPct - a.accuracyPct;
    if (a.elapsedSec !== b.elapsedSec) return a.elapsedSec - b.elapsedSec;
    return a.displayName.localeCompare(b.displayName);
  });

  // For Term Grand Challenge, identify the fastest high-accuracy finisher (>=80% & >=5 solved)
  let fastestSpeedStarUid: string | null = null;
  if (sessionKind === 'challenge') {
    const eligible = sorted.filter(
      (e) => e.accuracyPct >= 80 && e.solvedCount >= Math.min(5, Math.max(1, e.totalPuzzles))
    );
    if (eligible.length > 0) {
      const fastest = [...eligible].sort((a, b) => a.elapsedSec - b.elapsedSec)[0];
      fastestSpeedStarUid = fastest.studentUid;
    }
  }

  return sorted.map((entry, idx) => {
    const rank = idx + 1;
    const prizes: WarmupPrizeId[] = [];

    if (sessionKind === 'challenge') {
      if (rank === 1 && entry.solvedCount > 0) prizes.push('term_champion');
      else if (rank === 2 && entry.solvedCount > 0) prizes.push('silver');
      else if (rank === 3 && entry.solvedCount > 0) prizes.push('bronze');

      if (
        entry.accuracyPct === 100 &&
        entry.attemptedCount >= Math.min(5, Math.max(1, entry.totalPuzzles))
      ) {
        prizes.push('flawless_master');
      }
      if (fastestSpeedStarUid && entry.studentUid === fastestSpeedStarUid) {
        prizes.push('speed_star');
      }
      if (
        entry.totalPuzzles > 0 &&
        entry.solvedCount >= Math.ceil(entry.totalPuzzles * 0.5)
      ) {
        prizes.push('challenge_finisher');
      }
    } else {
      if (rank === 1 && entry.solvedCount > 0) prizes.push('gold');
      else if (rank === 2 && entry.solvedCount > 0) prizes.push('silver');
      else if (rank === 3 && entry.solvedCount > 0) prizes.push('bronze');

      if (entry.accuracyPct === 100 && entry.attemptedCount >= 3) {
        prizes.push('sharpshooter');
      }
      if (entry.streakBest >= 3) {
        prizes.push('on_fire');
      }
      if (
        entry.totalPuzzles > 0 &&
        entry.solvedCount >= entry.totalPuzzles &&
        entry.elapsedSec < durationSec
      ) {
        prizes.push('lightning');
      }
    }

    return { ...entry, rank, prizes };
  });
}

/**
 * Aggregates missed puzzle frequencies across class results for teacher review.
 */
export function aggregateTopMissed(
  entries: readonly WarmupResultEntry[]
): Array<{ puzzleId: string; missCount: number }> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    for (const pid of entry.missedPuzzleIds) {
      counts.set(pid, (counts.get(pid) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .map(([puzzleId, missCount]) => ({ puzzleId, missCount }))
    .sort((a, b) => b.missCount - a.missCount);
}

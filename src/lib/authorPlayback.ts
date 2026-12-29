import {
  applyMove,
  createPosition,
  opposite,
  type BoardPosition,
  type BoardSize,
  type GameMove,
} from './goEngine';
import type { StoneColor } from '../types/curriculum';
import type { PuzzleAnswer } from '../types/puzzle';
import type { BoardPoint, BoardStone } from '../components/AuthorGoBoard';

const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

export interface PlayableVariation {
  id: string;
  label: string;
  note?: string;
  kind: 'ai' | 'wrong' | 'custom';
  moves: GameMove[];
  /** Black winrate in 0..100 (normalized from side-to-move perspective). */
  blackWinrate?: number;
  /** Black score lead (positive = Black ahead, negative = White ahead). */
  blackScoreLead?: number;
  /** Points lost relative to best move (if provided). */
  scoreDrop?: number;
}

export interface PlaybackSnapshot {
  stones: BoardStone[];
  toPlay: StoneColor;
  lastMove: BoardPoint | null;
  error: string | null;
}

function isEngineBoardSize(size: number): size is BoardSize {
  return size === 9 || size === 13 || size === 19;
}

export function normalizeBlackWinrate(
  sideToMoveWinrate: number | undefined,
  toPlay: StoneColor
): number | undefined {
  if (
    typeof sideToMoveWinrate !== 'number' ||
    !Number.isFinite(sideToMoveWinrate)
  ) {
    return undefined;
  }
  const clamped = Math.max(0, Math.min(100, sideToMoveWinrate));
  return toPlay === 'B' ? clamped : Math.max(0, Math.min(100, 100 - clamped));
}

export function normalizeBlackScoreLead(
  sideToMoveScoreLead: number | undefined,
  toPlay: StoneColor
): number | undefined {
  if (
    typeof sideToMoveScoreLead !== 'number' ||
    !Number.isFinite(sideToMoveScoreLead)
  ) {
    return undefined;
  }
  return toPlay === 'B' ? sideToMoveScoreLead : -sideToMoveScoreLead;
}

function parseGtpMove(
  entry: string,
  boardSize: number,
  color: StoneColor
): GameMove | null {
  const clean = entry.trim().toUpperCase();
  if (clean === 'PASS' || clean === '') {
    return { type: 'pass', color };
  }
  const match = /^([A-HJ-T])([1-9]\d*)$/.exec(clean);
  if (!match) return null;
  const x = GTP_COLS.indexOf(match[1]);
  const y = boardSize - Number(match[2]);
  if (x < 0 || x >= boardSize || y < 0 || y >= boardSize) return null;
  return { type: 'play', color, x, y };
}

function answerToGameMove(answer: PuzzleAnswer, color: StoneColor): GameMove {
  if ('type' in answer && answer.type === 'pass') {
    return { type: 'pass', color };
  }
  const pt = answer as { x: number; y: number };
  return { type: 'play', color, x: pt.x, y: pt.y };
}

function sameMove(a: GameMove, b: GameMove): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'pass') return true;
  return b.type === 'play' && a.x === b.x && a.y === b.y;
}

/**
 * Builds playable variations directly from Codex's MoveAnalysisMeta on rightMoves & wrongMoves:
 * - Reads `pv?: string[]` (GTP coordinates, ideally >= 5 moves)
 * - Normalizes `winrate` and `scoreLead` from side-to-move (`toPlay`) into Black/White perspective
 * - Preserves `note` (e.g. '实战恶手', '普通次选') and `scoreDrop`
 */
export function buildVariationsFromAnswers(params: {
  boardSize: number;
  toPlay: StoneColor;
  rightMoves?: readonly PuzzleAnswer[];
  wrongMoves?: readonly PuzzleAnswer[];
  aiPrefix: string;
  wrongPrefix: string;
}): PlayableVariation[] {
  const { boardSize, toPlay, rightMoves, wrongMoves, aiPrefix, wrongPrefix } =
    params;
  const result: PlayableVariation[] = [];

  const convertAnswer = (
    answer: PuzzleAnswer,
    kind: 'ai' | 'wrong',
    index: number
  ): PlayableVariation => {
    const firstMove = answerToGameMove(answer, toPlay);
    const moves: GameMove[] = [];

    if (Array.isArray(answer.pv) && answer.pv.length > 0) {
      let turn: StoneColor = toPlay;
      const firstPv = parseGtpMove(answer.pv[0], boardSize, turn);
      if (firstPv && sameMove(firstPv, firstMove)) {
        for (const token of answer.pv) {
          const parsed = parseGtpMove(token, boardSize, turn);
          if (!parsed) break;
          moves.push(parsed);
          turn = opposite(turn);
        }
      } else {
        moves.push(firstMove);
        turn = opposite(toPlay);
        for (const token of answer.pv) {
          const parsed = parseGtpMove(token, boardSize, turn);
          if (!parsed) break;
          moves.push(parsed);
          turn = opposite(turn);
        }
      }
    } else {
      moves.push(firstMove);
    }

    const coordLabel =
      answer.gtp ??
      (firstMove.type === 'pass'
        ? 'PASS'
        : `${GTP_COLS[firstMove.x] ?? '?'}${boardSize - firstMove.y}`);

    const prefix = kind === 'ai' ? aiPrefix : wrongPrefix;
    const baseLabel = answer.note ? `${answer.note} ${coordLabel}` : `${prefix} ${coordLabel}`;

    return {
      id: `${kind}-${index}`,
      label: baseLabel,
      note: answer.note,
      kind,
      moves,
      blackWinrate: normalizeBlackWinrate(answer.winrate, toPlay),
      blackScoreLead: normalizeBlackScoreLead(answer.scoreLead, toPlay),
      scoreDrop: answer.scoreDrop,
    };
  };

  (rightMoves ?? []).forEach((ans, idx) => {
    result.push(convertAnswer(ans, 'ai', idx));
  });
  (wrongMoves ?? []).forEach((ans, idx) => {
    result.push(convertAnswer(ans, 'wrong', idx));
  });

  return result;
}

/**
 * Replays `moves.slice(0, step)` on top of `initialStones` using goEngine.ts
 * (full captures & ko validation for 9/13/19 boards).
 */
export function replayVariationToStep(
  boardSize: number,
  initialStones: readonly BoardStone[],
  initialToPlay: StoneColor,
  moves: readonly GameMove[],
  step: number
): PlaybackSnapshot {
  const clampedStep = Math.max(0, Math.min(moves.length, step));

  if (!isEngineBoardSize(boardSize)) {
    const map = new Map<string, BoardStone>();
    for (const s of initialStones) map.set(`${s.x},${s.y}`, { ...s });
    let toPlay: StoneColor = initialToPlay;
    let lastMove: BoardPoint | null = null;
    for (let i = 0; i < clampedStep; i += 1) {
      const m = moves[i];
      if (m.type === 'play') {
        map.set(`${m.x},${m.y}`, { x: m.x, y: m.y, color: m.color });
        lastMove = { x: m.x, y: m.y };
      } else {
        lastMove = null;
      }
      toPlay = opposite(m.color);
    }
    return {
      stones: Array.from(map.values()),
      toPlay,
      lastMove,
      error: null,
    };
  }

  let position: BoardPosition = createPosition(boardSize, 0);
  for (const s of initialStones) {
    if (s.x >= 0 && s.x < boardSize && s.y >= 0 && s.y < boardSize) {
      position.board[s.y][s.x] = s.color;
    }
  }
  position = { ...position, toPlay: initialToPlay };

  let lastMove: BoardPoint | null = null;
  let error: string | null = null;

  for (let i = 0; i < clampedStep; i += 1) {
    const move = moves[i];
    try {
      position = applyMove(position, move, { allowResumeAfterPasses: true });
      lastMove = move.type === 'play' ? { x: move.x, y: move.y } : null;
    } catch (err: unknown) {
      error = err instanceof Error ? err.message : 'Illegal move';
      break;
    }
  }

  const stones: BoardStone[] = [];
  for (let y = 0; y < boardSize; y += 1) {
    for (let x = 0; x < boardSize; x += 1) {
      const c = position.board[y][x];
      if (c) stones.push({ x, y, color: c });
    }
  }

  return {
    stones,
    toPlay: position.toPlay,
    lastMove,
    error,
  };
}

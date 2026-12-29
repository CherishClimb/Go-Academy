import type { BoardPosition, StoneColor } from '../lib/goEngine';
import {
  detectUnfinishedGame,
  judgePositionFromEstimate,
  type GoRuleset,
} from '../lib/goScoring';
import { playCorrectChime } from '../lib/stoneSound';
import type { GameDoc } from '../types/phase3';
import { agreeMutualEndGame } from './gameService';
import { estimateBoardWithCpuFallback } from './scoreService';

/**
 * Shared mutual-end judgment orchestration used by both GameRoomPage and InClassMatchStage
 * so scoring, CPU fallback, komi-parity snapping, and early-end metadata stay 100% consistent (Codex Section 5).
 */
export async function confirmMutualEndWithJudgment(params: {
  game: GameDoc;
  actorUid: string;
  board: BoardPosition['board'];
  toPlay: StoneColor;
  blackCaptures: number;
  whiteCaptures: number;
}): Promise<void> {
  const { game, actorUid, board, toPlay, blackCaptures, whiteCaptures } = params;
  const ruleset: GoRuleset = game.ruleset ?? 'chinese';

  const precision = await estimateBoardWithCpuFallback({
    boardSize: game.boardSize,
    board,
    toPlay,
    ruleset,
    komi: game.komi,
    handicap: game.handicap,
    moves: game.moves,
    maxVisits: 40,
    forEndGameJudgment: true,
  });

  const unfinishedCheck = detectUnfinishedGame({
    boardSize: game.boardSize,
    board,
    toPlay,
    ruleset,
    komi: game.komi,
    moveCount: game.moves.length,
    capturedByBlack: blackCaptures,
    capturedByWhite: whiteCaptures,
  });

  const judged = judgePositionFromEstimate({
    board,
    toPlay,
    ruleset,
    komi: game.komi,
    capturedByBlack: blackCaptures,
    capturedByWhite: whiteCaptures,
    estimate: precision.estimate,
  });

  playCorrectChime();
  await agreeMutualEndGame(game.id, actorUid, {
    result: judged.resultText,
    winner: judged.winner,
    margin: judged.margin,
    source: precision.source,
    endedEarlyUnfinished:
      Boolean(game.endRequestUnfinished) || unfinishedCheck.isUnfinished,
  });
}

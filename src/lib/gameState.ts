import type { GameDoc, GameScoringState } from '../types/phase3';
import { replayMoves, type BoardPosition } from './goEngine.ts';
import {
  estimateUnfinishedBoard,
  formatScoreResultText,
  replayPositionWithCaptures,
  scoreGoPosition,
  type MonteCarloEstimate,
  type ScoreResult,
} from './goScoring.ts';

/**
 * The position the next move of an active game is played in.
 *
 * The stored pass count wins over the replayed one. "Resume" sets it to 0 while the passes stay in the
 * record (two of them, or one when the teacher opened scoring), and later passes count from there.
 */
export function positionForNextMove(
  game: Pick<GameDoc, 'boardSize' | 'moves' | 'handicap' | 'toPlay' | 'consecutivePasses'>
): BoardPosition {
  const replayed = replayMoves(game.boardSize, game.moves, game.handicap, {
    allowResumeAfterPasses: true,
  });
  let passesAtEnd = 0;
  while (game.moves.at(-1 - passesAtEnd)?.type === 'pass') passesAtEnd += 1;
  const { consecutivePasses } = game;
  if (replayed.toPlay !== game.toPlay || consecutivePasses > passesAtEnd || consecutivePasses > 1) {
    throw new Error('Stored game state disagrees with move history.');
  }
  if (consecutivePasses === replayed.consecutivePasses) return replayed;
  return { ...replayed, consecutivePasses, finished: false, previousBoardKey: null };
}

/**
 * Whether play may go on from the scoring phase. A game that already ended (the teacher reopened it
 * to score it) keeps its result and SGF, and the security rules accept no more moves for it.
 */
export function canResumePlay(game: Pick<GameDoc, 'status' | 'result'>): boolean {
  return game.status === 'scoring' && !game.result;
}

/**
 * The automatic verdict of an early end, as long as it is still the result of the game. Once the
 * teacher has decided differently, only the teacher's result counts.
 */
export function automaticVerdict(
  game: Pick<GameDoc, 'result' | 'judgedSummary'>
): NonNullable<GameDoc['judgedSummary']> | null {
  const judged = game.judgedSummary;
  if (!judged) return null;
  const lead =
    judged.winner === 'Draw' ? 0 : judged.winner === 'B' ? judged.margin : -judged.margin;
  return formatScoreResultText(lead).resultText === game.result ? judged : null;
}

/**
 * Score of a game for these dead stones. What is stored here is what the players see, agree to and
 * get as the result; agreeing never computes it again, because open borders are only an estimate.
 */
export function scoringState(
  game: Pick<GameDoc, 'boardSize' | 'moves' | 'handicap' | 'ruleset' | 'komi'>,
  deadStones: readonly string[],
  useEstimate: boolean,
  blackAgreed: boolean,
  whiteAgreed: boolean,
  disputeRequested = false,
  precomputedEstimate?: MonteCarloEstimate,
  precisionApplied = false
): GameScoringState {
  const replayed = replayPositionWithCaptures(
    game.boardSize,
    game.moves,
    game.handicap
  );
  const score = scoreGoPosition({
    board: replayed.board,
    toPlay: replayed.toPlay,
    ruleset: game.ruleset ?? 'chinese',
    komi: game.komi,
    deadStones,
    capturedByBlack: replayed.blackCaptures,
    capturedByWhite: replayed.whiteCaptures,
    useEstimate,
    precomputedEstimate,
  });
  return {
    deadStones: score.deadStones,
    blackAgreed,
    whiteAgreed,
    useEstimate,
    precisionApplied,
    disputeRequested,
    blackTotal: score.blackTotal,
    whiteTotal: score.whiteTotal,
    resultPreview: score.resultText,
  };
}

/** Scoring at its start, with the dead stones suggested by the program. */
export function openScoring(game: Parameters<typeof scoringState>[0]): GameScoringState {
  const { board, toPlay } = replayPositionWithCaptures(game.boardSize, game.moves, game.handicap);
  const { suggestedDeadStones } = estimateUnfinishedBoard(board, toPlay);
  return scoringState(game, suggestedDeadStones, true, false, false);
}

/**
 * The stored score together with the map of a score computed in this browser. The first candidate
 * with the stored result is taken; if none has it, `detailsFit` is false and the breakdown into
 * stones and territory must not be shown.
 */
export function storedScore(
  scoring: GameScoringState,
  candidates: readonly (() => ScoreResult)[]
): ScoreResult & { detailsFit: boolean } {
  let score = candidates[0]();
  for (const next of candidates.slice(1)) {
    if (score.resultText === scoring.resultPreview) break;
    score = next();
  }
  return {
    ...score,
    detailsFit: score.resultText === scoring.resultPreview,
    resultText: scoring.resultPreview,
    blackTotal: scoring.blackTotal,
    whiteTotal: scoring.whiteTotal,
  };
}

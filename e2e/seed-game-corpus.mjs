/**
 * 65 deterministic test games: 25 in class, 40 after class (past CLASS_GAMES_LIVE_LIMIT = 60).
 *
 *   node e2e/seed-game-corpus.mjs                 write the SGF files and manifest.json only
 *   node e2e/seed-game-corpus.mjs --seed <class>  also write the games to the LOCAL emulator
 *
 * Output: audit/e2e_sgf_corpus/ (gitignored). Moves are synthetic; legality, scores and SGF text
 * all come from the app's own engine, so nothing here is an invented result.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getNodePosition, normalizeTree, replayMoves } from '../src/lib/goEngine.ts';
import {
  defaultKomiFor,
  estimateUnfinishedBoard,
  judgePositionFromEstimate,
  replayPositionWithCaptures,
  scoreGoPosition,
} from '../src/lib/goScoring.ts';
import { exportGameToSgf, parseSgf } from '../src/lib/sgf.ts';
import { FS_EMU, PROJECT_ID, setFsDoc } from './helpers/emulator.ts';
import { playSyntheticGame } from './helpers/syntheticGame.mjs';

const RESUME = { allowResumeAfterPasses: true };
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CORPUS_DIR = path.join(ROOT, 'audit', 'e2e_sgf_corpus');

/** Newest game. Each following game in CORPUS_ORDER is seven minutes older. */
export const NEWEST_UPDATE_MS = Date.UTC(2026, 11, 20, 18, 0, 0);
const STEP_MS = 7 * 60_000;
const CLOCK = { mainSec: 600, byoYomiSec: 30, byoYomiPeriods: 3 };

const PLAYERS = [
  'Mia', 'Ben', 'Lena', 'Tom', 'Emma', 'Paul', 'Lina', 'Max',
  'Ida', 'Leo', 'Nora', 'Finn', 'Yuna', 'Kai', 'Xiaoyu', 'Hao',
].map((name, i) => ({ uid: `corpus-player-${String(i + 1).padStart(2, '0')}`, name }));

const play = (color, x, y) => ({ type: 'play', color, x, y });
const pass = (color) => ({ type: 'pass', color });
const sequence = (points, first = 'B') =>
  points.map(([x, y], i) => play((i % 2 === 0) === (first === 'B') ? 'B' : 'W', x, y));

/** Black surrounds three corner stones and takes them with move 7. */
export const CAPTURE_THREE = sequence([[0, 1], [0, 0], [1, 1], [1, 0], [2, 1], [2, 0], [3, 0]]);
/** White takes the corner stone with move 4. */
export const CAPTURE_ONE = sequence([[0, 0], [1, 0], [4, 4], [0, 1]]);
/** Move 8 takes the ko, moves 9 and 10 are the threat and its answer, move 11 takes it back. */
export const KO_FIGHT = sequence([
  [4, 3], [5, 3], [3, 4], [6, 4], [4, 5], [5, 5], [5, 4], [4, 4], [2, 2], [6, 6], [5, 4],
]);

// ---------------------------------------------------------------- where the moves come from

const upTo = (boardSize, seed, maxMoves, extra = {}) =>
  playSyntheticGame({ boardSize, seed, maxMoves, ...extra }).moves;

/** Every seed below is fixed on purpose. A change to the player that breaks one fails loudly. */
function finished(ending, options) {
  const game = playSyntheticGame(options);
  if (game.ending !== ending) {
    throw new Error(`Seed ${options.seed} (${options.boardSize}x${options.boardSize}): ${game.ending}, expected ${ending}`);
  }
  return game;
}

const toTheEnd = (boardSize, seed, extra = {}) =>
  finished('passes', { boardSize, seed, maxMoves: boardSize * boardSize, ...extra }).moves;

function captureGo(winner, target, seed) {
  const game = finished('captured', { boardSize: 9, seed, captureTarget: target });
  if (game.position.captures[winner] < target) throw new Error(`Seed ${seed}: wrong winner`);
  return game.moves;
}

/** Opening and middle game, both pass, the players resume, then play it out. */
function resumedGame(boardSize, seed, before, after = Infinity) {
  const opening = upTo(boardSize, seed, before);
  const { toPlay } = replayMoves(boardSize, opening, 0);
  const prefix = [...opening, pass(toPlay), pass(toPlay === 'B' ? 'W' : 'B')];
  if (after !== Infinity) return upTo(boardSize, seed + 1, prefix.length + after, { prefix });
  return toTheEnd(boardSize, seed + 1, { prefix });
}

/**
 * One line per game. `status` is the stored status; `end` says how a finished game ended:
 * score | resign | timeout | capture | pending | judged | verdict.
 */
const IN_CLASS = [
  { id: 'in-01-capture3-black', size: 9, target: 3, moves: CAPTURE_THREE, end: 'capture', smoke: 'Capture Go: three stones taken, result B+C', scenario: 'Capture Go, Black takes 3' },
  { id: 'in-02-capture1-white', size: 9, target: 1, moves: CAPTURE_ONE, end: 'capture', scenario: 'Capture Go, White takes 1' },
  { id: 'in-03-capture5-black', size: 9, target: 5, moves: () => captureGo('B', 5, 30), end: 'capture', scenario: 'Capture Go, Black takes 5' },
  { id: 'in-04-capture3-white', size: 9, target: 3, moves: () => captureGo('W', 3, 40), end: 'capture', scenario: 'Capture Go, White takes 3' },
  { id: 'in-05-capture5-active', size: 9, target: 5, moves: () => upTo(9, 51, 14), status: 'active', scenario: 'Capture Go in progress' },
  { id: 'in-06-active-no-moves', size: 9, target: 3, moves: [], status: 'active', scenario: 'Left right after the start, 0 moves' },
  { id: 'in-07-active-9x9', size: 9, moves: () => upTo(9, 71, 24), status: 'active', scenario: 'Standard game in progress' },
  { id: 'in-08-active-end-request', size: 9, moves: () => upTo(9, 81, 20), status: 'active', endRequest: 'B', scenario: 'Black asked to end an unfinished game' },
  { id: 'in-09-active-13x13', size: 13, moves: () => upTo(13, 91, 45), status: 'active', scenario: 'Standard game in progress' },
  { id: 'in-10-active-19x19', size: 19, moves: () => upTo(19, 101, 80), status: 'active', scenario: 'Standard game in progress' },
  { id: 'in-11-active-expired', size: 13, moves: () => upTo(13, 111, 31), status: 'active', clock: 'expired', scenario: 'Clock has run out, win not claimed yet' },
  { id: 'in-12-scoring', size: 9, moves: () => toTheEnd(9, 120), status: 'scoring', scenario: 'Scoring, nobody agreed yet' },
  { id: 'in-13-scoring-dispute', size: 9, moves: () => toTheEnd(9, 132), status: 'scoring', dispute: true, scenario: 'Scoring, dispute raised' },
  { id: 'in-14-scoring-one-agreed', size: 13, moves: () => toTheEnd(13, 141), status: 'scoring', agreed: 'B', scenario: 'Scoring, only Black agreed' },
  { id: 'in-15-scoring-19x19', size: 19, moves: () => toTheEnd(19, 1020), status: 'scoring', scenario: 'Scoring, nobody agreed yet' },
  { id: 'in-16-score-9x9', size: 9, moves: () => toTheEnd(9, 160), end: 'score', scenario: 'Finished by score' },
  { id: 'in-17-score-13x13', size: 13, moves: () => toTheEnd(13, 4026), end: 'score', scenario: 'Finished by score' },
  { id: 'in-18-resign-19x19', size: 19, moves: () => upTo(19, 181, 112), end: 'resign', winner: 'B', scenario: 'White resigned' },
  { id: 'in-19-resign-9x9', size: 9, moves: () => upTo(9, 191, 33), end: 'resign', winner: 'W', scenario: 'Black resigned' },
  { id: 'in-20-timeout-13x13', size: 13, moves: () => upTo(13, 201, 57), end: 'timeout', scenario: 'White lost on time' },
  { id: 'in-21-timeout-9x9', size: 9, moves: () => upTo(9, 211, 26), end: 'timeout', scenario: 'Black lost on time' },
  { id: 'in-22-early-judged', size: 9, moves: () => upTo(9, 221, 28), end: 'judged', scenario: 'Ended early, judged on the position' },
  { id: 'in-23-early-pending', size: 9, moves: () => upTo(9, 231, 22), end: 'pending', scenario: 'Ended early, waiting for the teacher' },
  { id: 'in-24-score-japanese', size: 9, ruleset: 'japanese', moves: () => toTheEnd(9, 248), end: 'score', scenario: 'Finished by score, Japanese rules' },
  { id: 'in-25-active-one-pass', size: 9, moves: () => [...upTo(9, 251, 30), pass('B')], status: 'active', scenario: 'One side has passed' },
];

const AFTER_CLASS = [
  { id: 'after-01-scheduled-time', size: 9, moves: [], status: 'scheduled', time: 'Sat 15:00', scenario: 'Scheduled with a time' },
  { id: 'after-02-scheduled-time', size: 13, moves: [], status: 'scheduled', time: '2027-01-09 15:00', scenario: 'Scheduled with a time' },
  { id: 'after-03-scheduled-open-time', size: 9, target: 3, moves: [], status: 'scheduled', scenario: 'Scheduled without a time, Capture Go' },
  { id: 'after-04-scheduled-open-time', size: 19, moves: [], status: 'scheduled', scenario: 'Scheduled without a time' },
  { id: 'after-05-open-9x9', size: 9, moves: [], status: 'open', scenario: 'Waiting for an opponent' },
  { id: 'after-06-open-13x13', size: 13, moves: [], status: 'open', scenario: 'Waiting for an opponent' },
  { id: 'after-07-open-capture', size: 9, target: 5, moves: [], status: 'open', scenario: 'Waiting for an opponent, Capture Go' },
  { id: 'after-08-active-no-moves', size: 9, moves: [], status: 'active', scenario: 'Left right after the start, 0 moves' },
  { id: 'after-09-active-end-request', size: 13, moves: () => upTo(13, 1091, 40), status: 'active', endRequest: 'W', scenario: 'White asked to end an unfinished game' },
  { id: 'after-10-active-expired', size: 9, moves: () => upTo(9, 1101, 18), status: 'active', clock: 'expired', scenario: 'Clock has run out, win not claimed yet' },
  { id: 'after-11-active-legacy', size: 13, legacy: true, moves: () => upTo(13, 1111, 60), status: 'active', scenario: 'Old document, in progress' },
  { id: 'after-12-active-resumed', size: 9, moves: () => resumedGame(9, 1121, 30, 4), status: 'active', scenario: 'Resumed after two passes, in progress' },
  { id: 'after-13-active-19x19', size: 19, moves: () => upTo(19, 1131, 140), status: 'active', scenario: 'Long game in progress' },
  { id: 'after-14-scoring', size: 13, moves: () => toTheEnd(13, 1143), status: 'scoring', scenario: 'Scoring, nobody agreed yet' },
  { id: 'after-15-scoring-one-agreed', size: 9, moves: () => toTheEnd(9, 1150), status: 'scoring', agreed: 'B', scenario: 'Scoring, only Black agreed' },
  { id: 'after-16-scoring-dispute', size: 9, moves: () => toTheEnd(9, 1166), status: 'scoring', dispute: true, scenario: 'Scoring, dispute raised' },
  { id: 'after-17-scoring-handicap', size: 13, handicap: 2, moves: () => toTheEnd(13, 1178, { handicap: 2 }), status: 'scoring', scenario: 'Scoring a handicap game' },
  { id: 'after-18-cancelled', size: 9, moves: [], status: 'cancelled', scenario: 'Cancelled before the first move' },
  { id: 'after-19-cancelled', size: 9, moves: () => upTo(9, 1191, 11), status: 'cancelled', scenario: 'Cancelled while playing' },
  { id: 'after-20-handicap2-19x19', size: 19, handicap: 2, moves: () => toTheEnd(19, 2074, { handicap: 2 }), end: 'score', scenario: 'HA[2], finished by score' },
  { id: 'after-21-handicap4-13x13', size: 13, handicap: 4, moves: () => toTheEnd(13, 5059, { handicap: 4 }), end: 'score', smoke: 'Handicap stones and White to start: HA[4]', scenario: 'HA[4], finished by score' },
  { id: 'after-22-ko-fight', size: 9, moves: () => toTheEnd(9, 1270, { prefix: KO_FIGHT }), end: 'score', smoke: 'Ko taken, threat, answer, ko taken back', scenario: 'Ko with a threat in between' },
  { id: 'after-23-multi-capture', size: 9, moves: () => toTheEnd(9, 1230, { prefix: CAPTURE_THREE }), end: 'score', scenario: 'Several stones captured at once' },
  { id: 'after-24-pass-resume', size: 9, moves: () => resumedGame(9, 1249, 36), end: 'score', smoke: 'Pass, pass, resume, play, finish', scenario: 'Resumed after two passes, then finished' },
  { id: 'after-25-short', size: 9, moves: () => upTo(9, 1251, 6), end: 'resign', winner: 'W', smoke: 'Only 6 moves', scenario: 'Very short game' },
  { id: 'after-26-long-19x19', size: 19, moves: () => toTheEnd(19, 3019), end: 'score', smoke: 'More than 200 moves on 19x19', scenario: 'Long game, finished by score' },
  { id: 'after-27-japanese-13x13', size: 13, ruleset: 'japanese', moves: () => toTheEnd(13, 6001), end: 'score', smoke: 'Japanese rules, komi 6.5', scenario: 'Finished by score, Japanese rules' },
  { id: 'after-28-japanese-19x19', size: 19, ruleset: 'japanese', moves: () => upTo(19, 1281, 150), end: 'resign', winner: 'B', scenario: 'White resigned, Japanese rules' },
  { id: 'after-29-legacy-score', size: 9, legacy: true, moves: () => toTheEnd(9, 1291), end: 'score', scenario: 'Old document, finished by score' },
  { id: 'after-30-legacy-resign', size: 19, legacy: true, moves: () => upTo(19, 1301, 95), end: 'resign', winner: 'W', scenario: 'Old document, Black resigned' },
  { id: 'after-31-early-pending', size: 13, moves: () => upTo(13, 1311, 38), end: 'pending', smoke: 'Ended early without a result: RE[?]', scenario: 'Ended early, waiting for the teacher' },
  { id: 'after-32-early-judged', size: 13, moves: () => upTo(13, 1321, 52), end: 'judged', scenario: 'Ended early, judged on the position' },
  { id: 'after-33-capture-white', size: 9, target: 3, moves: () => captureGo('W', 3, 1330), end: 'capture', scenario: 'Capture Go, White takes 3' },
  { id: 'after-34-capture-black', size: 9, target: 5, moves: () => captureGo('B', 5, 1343), end: 'capture', scenario: 'Capture Go, Black takes 5' },
  { id: 'after-35-timeout', size: 9, moves: () => upTo(9, 1351, 41), end: 'timeout', scenario: 'White lost on time' },
  { id: 'after-36-verdict', size: 9, moves: () => upTo(9, 1361, 35), end: 'verdict', result: 'W+Adj', scenario: 'Decided by the teacher' },
  { id: 'after-37-verdict-draw', size: 9, moves: () => upTo(9, 1371, 44), end: 'verdict', result: 'Draw', scenario: 'Declared a draw by the teacher' },
  { id: 'after-38-resign-no-moves', size: 9, moves: [], end: 'resign', winner: 'W', scenario: 'Resigned before the first move' },
  { id: 'after-39-score-13x13', size: 13, moves: () => toTheEnd(13, 7026), end: 'score', scenario: 'Finished by score' },
  { id: 'after-40-legacy-score', size: 13, legacy: true, moves: () => toTheEnd(13, 8005), end: 'score', scenario: 'Old document, finished by score' },
];

/** The oldest five: one of each state, so the page behind the live limit is not just finished games. */
const OLDEST = [
  'after-02-scheduled-time', 'after-07-open-capture', 'after-13-active-19x19',
  'after-16-scoring-dispute', 'after-40-legacy-score',
];
const isOldest = (game) => OLDEST.includes(game.id);
const recentAfterClass = AFTER_CLASS.filter((game) => !isOldest(game));

/** Newest first, in class and after class mixed. */
const CORPUS_ORDER = [
  ...IN_CLASS.flatMap((game, i) => [game, recentAfterClass[i]]),
  ...recentAfterClass.slice(IN_CLASS.length),
  ...AFTER_CLASS.filter(isOldest),
];

// ---------------------------------------------------------------- building the stored documents

function estimateAndScore(game) {
  const replayed = replayPositionWithCaptures(game.boardSize, game.moves, game.handicap);
  const estimate = estimateUnfinishedBoard(replayed.board, replayed.toPlay);
  const common = {
    board: replayed.board,
    toPlay: replayed.toPlay,
    ruleset: game.ruleset,
    komi: game.komi,
    capturedByBlack: replayed.blackCaptures,
    capturedByWhite: replayed.whiteCaptures,
  };
  return {
    score: scoreGoPosition({
      ...common,
      deadStones: estimate.suggestedDeadStones,
      useEstimate: true,
      precomputedEstimate: estimate,
    }),
    judged: judgePositionFromEstimate({ ...common, estimate }),
  };
}

function buildGame(spec, index, sessionType) {
  const moves = typeof spec.moves === 'function' ? spec.moves() : spec.moves;
  const handicap = spec.handicap ?? 0;
  const ruleset = spec.ruleset ?? 'chinese';
  const status = spec.status ?? 'finished';
  const position = replayMoves(spec.size, moves, handicap, RESUME);
  const black = PLAYERS[(index * 2) % PLAYERS.length];
  const white = PLAYERS[(index * 2 + 1 + Math.floor((index * 2) / PLAYERS.length) * 2) % PLAYERS.length];
  const updatedMs = NEWEST_UPDATE_MS - index * STEP_MS;
  const timed = spec.clock === 'expired' || spec.end === 'timeout';
  const side = (color, sec, periods) =>
    color === 'B' ? { blackMainSec: sec, blackPeriods: periods } : { whiteMainSec: sec, whitePeriods: periods };
  const loser = position.toPlay;
  const other = loser === 'B' ? 'W' : 'B';

  const game = {
    id: spec.id,
    schemaVersion: 1,
    boardSize: spec.size,
    ruleset,
    ...(spec.target ? { captureTarget: spec.target } : {}),
    handicap,
    komi: spec.target ? 0 : defaultKomiFor(ruleset, handicap),
    timeControl: timed ? CLOCK : null,
    clock: timed
      ? {
          ...side(other, 240, CLOCK.byoYomiPeriods),
          // Expired but not claimed: one period left and hours since the last move.
          ...side(loser, 0, spec.end === 'timeout' ? 0 : 1),
          lastMoveAtMs: spec.end === 'timeout' ? null : updatedMs,
        }
      : null,
    scoring: null,
    status,
    sessionType,
    scheduledTime: spec.time ?? null,
    pairedByTeacher: sessionType === 'in_class' || status === 'scheduled',
    blackUid: black.uid,
    blackName: black.name,
    whiteUid: status === 'open' ? null : white.uid,
    whiteName: status === 'open' ? null : white.name,
    toPlay: position.toPlay,
    moves,
    // A resumed game keeps both passes in its history but counts from zero again.
    consecutivePasses: position.consecutivePasses,
    endRequestedBy: spec.endRequest ?? null,
    ...(spec.endRequest ? { endRequestUnfinished: true } : {}),
    result: null,
    sgf: null,
    reviewRequested: false,
    reviewedAt: null,
    version: moves.length + 1,
    createdAt: new Date(updatedMs - 60 * 60_000),
    updatedAt: new Date(updatedMs),
    finishedAt: status === 'finished' ? new Date(updatedMs) : null,
  };

  if (status === 'scoring' || spec.end === 'score') {
    const { score } = estimateAndScore(game);
    const done = spec.end === 'score';
    game.scoring = {
      deadStones: score.deadStones,
      blackAgreed: done || spec.agreed === 'B',
      whiteAgreed: done || spec.agreed === 'W',
      useEstimate: true,
      disputeRequested: Boolean(spec.dispute),
      blackTotal: score.blackTotal,
      whiteTotal: score.whiteTotal,
      resultPreview: score.resultText,
    };
    if (done) game.result = score.resultText;
  }
  if (spec.end === 'resign') game.result = `${spec.winner}+R`;
  if (spec.end === 'timeout') game.result = `${other}+T`;
  if (spec.end === 'verdict') game.result = spec.result;
  if (spec.end === 'capture') {
    game.result = position.captures.B >= spec.target ? 'B+C' : 'W+C';
  }
  if (spec.end === 'pending' || spec.end === 'judged') {
    game.endedEarlyUnfinished = true;
    game.reviewRequested = true;
    game.result = 'Pending';
    if (spec.end === 'judged') {
      const { judged } = estimateAndScore(game);
      game.result = judged.resultText;
      game.judgedSummary = { winner: judged.winner, margin: judged.margin, source: 'local' };
    }
  }
  if (status === 'finished') game.sgf = sgfOf(game);

  if (spec.legacy) {
    for (const field of [
      'schemaVersion', 'ruleset', 'captureTarget', 'timeControl', 'clock', 'scoring', 'sessionType',
      'scheduledTime', 'pairedByTeacher', 'endRequestedBy',
    ]) delete game[field];
  }
  return game;
}

/** The same text the app stores: an undecided game is exported as RE[?]. */
function sgfOf(game) {
  return exportGameToSgf({ ...game, result: game.result === 'Pending' ? '?' : game.result });
}

/**
 * Strict parse, then a replay to the last move. Throws on any fault.
 * `normalizeTree` checks every position once. `everyPosition` also opens each one from the start,
 * as the review page does (quadratic, about 10 s for all games, used by the unit test).
 */
export function verifySgf(sgf, game, { everyPosition = true } = {}) {
  const { tree, metadata, warnings } = parseSgf(sgf);
  if (warnings.length) throw new Error(`${game.id}: ${warnings.join('; ')}`);
  normalizeTree(tree, RESUME);
  let node = tree.nodes[tree.rootNodeId];
  let position = getNodePosition(tree, node.id, RESUME);
  const moves = [];
  while (node.children.length) {
    if (node.children.length > 1) throw new Error(`${game.id}: unexpected variation`);
    node = tree.nodes[node.children[0]];
    if (everyPosition || !node.children.length) position = getNodePosition(tree, node.id, RESUME);
    moves.push(node.move);
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const plain = (m) => (m.type === 'pass' ? [m.color] : [m.color, m.x, m.y]);
  if (!same(moves.map(plain), game.moves.map(plain))) throw new Error(`${game.id}: moves changed`);
  const expected = replayMoves(game.boardSize, game.moves, game.handicap, RESUME);
  if (!same(position.board, expected.board)) throw new Error(`${game.id}: final position changed`);
  if (
    metadata.boardSize !== game.boardSize ||
    metadata.handicap !== game.handicap ||
    metadata.komi !== game.komi
  ) throw new Error(`${game.id}: board size, handicap or komi changed`);
  return { moveCount: moves.length, result: metadata.result };
}

let cached = null;

/** All 65 games, newest first: `{ game, sgf, scenario, smokeReason }`. `game` has no classId yet. */
export function buildCorpus() {
  cached ??= CORPUS_ORDER.map((spec, index) => {
    const sessionType = IN_CLASS.includes(spec) ? 'in_class' : 'after_class';
    const game = buildGame(spec, index, sessionType);
    return {
      game,
      sessionType,
      sgf: game.sgf ?? sgfOf(game),
      scenario: spec.scenario,
      smokeReason: spec.smoke ?? null,
    };
  });
  return cached;
}

/** A file is written for every game that was started; waiting and cancelled games have none. */
const hasFile = ({ game }) => !['scheduled', 'open', 'cancelled'].includes(game.status);

export function exportCorpus(outDir = CORPUS_DIR) {
  const corpus = buildCorpus();
  const manifestPath = path.join(outDir, 'manifest.json');
  // Remove only what an earlier run wrote.
  if (existsSync(manifestPath)) {
    for (const entry of JSON.parse(readFileSync(manifestPath, 'utf8')).games) {
      if (entry.file) rmSync(path.join(outDir, entry.file), { force: true });
    }
  }
  const games = corpus.map((entry) => {
    const { game, sgf, sessionType, scenario, smokeReason } = entry;
    const { moveCount } = verifySgf(sgf, game, { everyPosition: false });
    const file = hasFile(entry) ? `${sessionType}/${game.id}.sgf` : null;
    if (file) {
      mkdirSync(path.join(outDir, sessionType), { recursive: true });
      writeFileSync(path.join(outDir, file), sgf, 'utf8');
    }
    return {
      id: game.id,
      file,
      sessionType,
      status: game.status,
      boardSize: game.boardSize,
      ruleset: game.ruleset ?? null,
      captureTarget: game.captureTarget ?? null,
      handicap: game.handicap,
      moveCount,
      result: game.result,
      scenario,
      kiSmokeBatch: smokeReason !== null,
      ...(smokeReason ? { smokeReason } : {}),
    };
  });
  const manifest = {
    note: 'Synthetic test games. Not real students, not model play.',
    total: games.length,
    files: games.filter((g) => g.file).length,
    games,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

/** Writes all 65 games to the local emulator. Refuses any other target. */
export async function seedCorpus(classId, { only = () => true } = {}) {
  const host = new URL(FS_EMU).hostname;
  if (!['127.0.0.1', 'localhost'].includes(host) || !PROJECT_ID.startsWith('demo-')) {
    throw new Error(`Refusing to seed ${PROJECT_ID} at ${host}: local emulator and demo- project only.`);
  }
  const games = buildCorpus().map((entry) => entry.game).filter(only);
  await Promise.all(games.map((game) => setFsDoc(`games/${game.id}`, { ...game, classId })));
  return games;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifest = exportCorpus();
  console.log(`${manifest.total} games checked, ${manifest.files} SGF files in ${CORPUS_DIR}`);
  const at = process.argv.indexOf('--seed');
  if (at > 0) {
    const classId = process.argv[at + 1];
    if (!classId) throw new Error('Usage: --seed <classId>');
    const seeded = await seedCorpus(classId);
    console.log(`${seeded.length} games written to the local emulator, class ${classId}`);
  }
}

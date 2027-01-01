import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addOlder, keepPushedOut, pageEnd, visibleClassGames,
} from '../src/lib/classGamePages.ts';
import {
  automaticVerdict, canResumePlay, openScoring, positionForNextMove, storedScore,
} from '../src/lib/gameState.ts';
import { applyMove, type GameMove } from '../src/lib/goEngine.ts';
import { replayPositionWithCaptures, scoreGoPosition } from '../src/lib/goScoring.ts';
import { buildCorpus } from '../e2e/seed-game-corpus.mjs';
import type { GameDoc } from '../src/types/phase3.ts';

const at = (seconds: number, nanoseconds = 0) =>
  ({ seconds, nanoseconds, toMillis: () => seconds * 1000 + nanoseconds / 1e6 }) as GameDoc['updatedAt'];
const game = (id: string, seconds: number, fields: Partial<GameDoc> = {}) =>
  ({ id, status: 'finished', version: 1, updatedAt: at(seconds), createdAt: null, ...fields }) as GameDoc;
const ids = (games: readonly GameDoc[]) => games.map((g) => g.id);

/** The database side: time descending, then ID descending, like the query in gameService. */
function query(all: readonly GameDoc[], after: ReturnType<typeof pageEnd>, limit: number): GameDoc[] {
  const key = (g: { updatedAt: GameDoc['updatedAt']; id: string }) =>
    `${String(g.updatedAt!.seconds).padStart(9, '0')}.${String(g.updatedAt!.nanoseconds).padStart(9, '0')} ${g.id}`;
  return [...all]
    .sort((a, b) => (key(a) < key(b) ? 1 : -1))
    .filter((g) => !after || key(g) < key(after))
    .slice(0, limit);
}

test('pages with equal times lose no game and repeat none', () => {
  // 65 games, only 4 different times; the live list arrives in the order of the screen.
  const all = Array.from({ length: 65 }, (_, i) => game(`g${String(i * 37 % 65).padStart(2, '0')}`, 100 + (i % 4)));
  const live = visibleClassGames(query(all, null, 20), []);
  let older: GameDoc[] = [];
  let cursor = pageEnd(live);
  const seen = ids(live);
  for (let page = query(all, cursor, 20); page.length > 0; page = query(all, cursor, 20)) {
    seen.push(...ids(page));
    older = addOlder(older, page);
    cursor = pageEnd(page);
  }
  assert.equal(seen.length, 65);
  assert.equal(new Set(seen).size, 65);
  assert.deepEqual(ids(visibleClassGames(live, older)).sort(), ids(all).sort());
});

test('the end of a page respects fractions of a millisecond and ignores unsent writes', () => {
  const games = [
    game('a', 5, { updatedAt: at(5, 1_001_000) }),
    game('b', 5, { updatedAt: at(5, 1_000_000) }),
    game('c', 0, { updatedAt: null }),
  ];
  assert.equal(pageEnd(games)?.id, 'b');
  assert.equal(pageEnd([games[2]]), null);
});

test('a game pushed out of the full live list stays visible, in its latest version', () => {
  const before = [game('c', 3), game('b', 2), game('a', 1, { version: 4 })];
  const now = [game('d', 4), game('c', 3), game('b', 2)];
  const older = keepPushedOut([game('a', 0, { version: 2 })], before, now, 3);
  assert.deepEqual(older.map((g) => [g.id, g.version]), [['a', 4]]);
  assert.deepEqual(ids(visibleClassGames(now, older)), ['d', 'c', 'b', 'a']);
  // A list that is not full drops a game only when it was deleted.
  assert.deepEqual(keepPushedOut([], before, [game('c', 3)], 3), []);
});

test('a game cancelled after it was loaded as an older one disappears', () => {
  const older = [game('a', 1, { status: 'active' })];
  const live = [game('a', 9, { status: 'cancelled', version: 2 })];
  assert.deepEqual(visibleClassGames(live, older), []);
});

const play = (color: 'B' | 'W', x: number, y: number): GameMove => ({ type: 'play', color, x, y });
const pass = (color: 'B' | 'W'): GameMove => ({ type: 'pass', color });
const stored = (moves: GameMove[], toPlay: 'B' | 'W', consecutivePasses: number) =>
  ({ boardSize: 9, handicap: 0, moves, toPlay, consecutivePasses }) as const;

test('play goes on after scoring that began after two, one or no passes', () => {
  const opening = [play('B', 2, 2), play('W', 6, 6)];
  const cases = [
    stored(opening, 'B', 0),
    stored([...opening, pass('B')], 'W', 1),
    stored([...opening, pass('B')], 'W', 0), // the teacher opened scoring after one pass
    stored([...opening, pass('B'), pass('W')], 'B', 0),
    stored([...opening, pass('B'), pass('W')], 'B', 1), // one pass, resume, one pass
    stored([...opening, pass('B'), pass('W'), pass('B')], 'W', 1),
  ];
  for (const state of cases) {
    const position = positionForNextMove(state);
    assert.equal(position.consecutivePasses, state.consecutivePasses);
    assert.equal(position.finished, false);
    const next = applyMove(position, pass(state.toPlay));
    assert.equal(next.finished, state.consecutivePasses === 1, 'two passes in a row end the game');
  }
});

test('a stored state that the moves cannot explain is still refused', () => {
  const moves = [play('B', 2, 2), pass('W')];
  for (const broken of [
    stored(moves, 'W', 1),
    stored(moves, 'B', 2),
    stored([play('B', 2, 2)], 'W', 1),
  ]) {
    assert.throws(() => positionForNextMove(broken), /disagrees with move history/);
  }
});

test('a game that already had a result can be scored but not resumed', () => {
  assert.equal(canResumePlay({ status: 'scoring', result: null }), true);
  assert.equal(canResumePlay({ status: 'scoring', result: 'Pending' }), false);
  assert.equal(canResumePlay({ status: 'scoring', result: 'B+3.5' }), false);
  assert.equal(canResumePlay({ status: 'active', result: null }), false);
});

test('the automatic verdict is shown only while it is the result', () => {
  const white = { winner: 'W', margin: 12.5, source: 'local' } as const;
  assert.equal(automaticVerdict({ result: 'W+12.5', judgedSummary: white }), white);
  for (const result of ['B+Adj', 'W+Adj', 'W+2.5', 'Draw', 'Pending', null]) {
    assert.equal(automaticVerdict({ result, judgedSummary: white }), null);
  }
  const draw = { winner: 'Draw', margin: 0, source: 'cloud' } as const;
  assert.equal(automaticVerdict({ result: 'Draw', judgedSummary: draw }), draw);
  assert.equal(automaticVerdict({ result: 'B+7', judgedSummary: { ...white, winner: 'B', margin: 7 } })?.margin, 7);
  assert.equal(automaticVerdict({ result: 'B+R', judgedSummary: null }), null);
});

const corpus = (buildCorpus() as Array<{ game: GameDoc }>).map((entry) => entry.game);

test('the score at the start of scoring is the one every browser computes', () => {
  let open = 0;
  for (const g of corpus) {
    if (g.captureTarget || g.moves.length === 0) continue;
    // The estimate takes long on larger boards: all of 9x9, and the unfinished ones of the others.
    if (g.boardSize !== 9 && g.status !== 'active') continue;
    const stored = openScoring(g);
    // Regression: after-12 opened with B+11.5; the page, and agreeing, turned it into W+4.5.
    const at = replayPositionWithCaptures(g.boardSize, g.moves, g.handicap);
    const inBrowser = scoreGoPosition({
      board: at.board, toPlay: at.toPlay, ruleset: g.ruleset ?? 'chinese', komi: g.komi,
      deadStones: stored.deadStones, capturedByBlack: at.blackCaptures, capturedByWhite: at.whiteCaptures,
      useEstimate: true,
    });
    const shown = storedScore(stored, [() => inBrowser]);
    assert.deepEqual([shown.resultText, shown.detailsFit], [stored.resultPreview, true], g.id);
    if (inBrowser.openBorderCount > 0) open += 1;
  }
  assert.ok(open > 10, 'the corpus has enough games with open borders');
});

test('a browser with another estimate still shows the stored score, without a breakdown', () => {
  const g = corpus.find((game) => game.id === 'after-12-active-resumed')!;
  const stored = { ...openScoring(g), resultPreview: 'B+99', blackTotal: 140, whiteTotal: 41 };
  const at = replayPositionWithCaptures(g.boardSize, g.moves, g.handicap);
  const score = scoreGoPosition({
    board: at.board, toPlay: at.toPlay, ruleset: 'chinese', komi: g.komi, deadStones: [],
    capturedByBlack: 0, capturedByWhite: 0,
  });
  const shown = storedScore(stored, [() => score, () => score]);
  assert.deepEqual(
    [shown.resultText, shown.blackTotal, shown.whiteTotal, shown.detailsFit],
    ['B+99', 140, 41, false]
  );
  const fits = { ...score, resultText: 'B+99' };
  assert.equal(storedScore(stored, [() => score, () => fits]).detailsFit, true);
});

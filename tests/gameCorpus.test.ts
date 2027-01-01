import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { SCALE_CONFIG } from '../src/config/scaleConfig.ts';
import { applyMove, replayMoves, type GameMove } from '../src/lib/goEngine.ts';
// @ts-expect-error plain JavaScript module without type declarations
import { buildCorpus, verifySgf } from '../e2e/seed-game-corpus.mjs';

interface CorpusEntry {
  game: Record<string, any>;
  sessionType: 'in_class' | 'after_class';
  sgf: string;
  smokeReason: string | null;
}

const corpus: CorpusEntry[] = buildCorpus();
const byId = (id: string) => {
  const entry = corpus.find((e) => e.game.id === id);
  assert.ok(entry, id);
  return entry;
};
const RESUME = { allowResumeAfterPasses: true };

test('the corpus has 25 in-class and 40 after-class games, past the live limit', () => {
  assert.equal(corpus.length, 65);
  assert.equal(new Set(corpus.map((e) => e.game.id)).size, 65);
  assert.equal(corpus.filter((e) => e.sessionType === 'in_class').length, 25);
  assert.ok(corpus.length > SCALE_CONFIG.CLASS_GAMES_LIVE_LIMIT);
  const times = corpus.map((e) => e.game.updatedAt.getTime());
  assert.ok(times.every((t, i) => i === 0 || t < times[i - 1]), 'strictly newest first');
});

test('all 65 SGF texts parse strictly and replay move by move to the stored position', () => {
  for (const { game, sgf } of corpus) {
    const { moveCount } = verifySgf(sgf, game);
    assert.equal(moveCount, game.moves.length, game.id);
  }
});

test('a damaged SGF is rejected, so the check above can fail', () => {
  const { game, sgf } = byId('in-02-capture1-white');
  assert.throws(() => verifySgf(sgf.replace('W[ba]', 'W[aa]'), game));
  assert.throws(() => verifySgf(sgf.replace('W[ba]', 'W[bb]'), game), /moves changed/);
});

test('stored turn, pass count and Capture Go results follow from the moves', () => {
  for (const { game } of corpus) {
    const position = replayMoves(game.boardSize, game.moves, game.handicap, RESUME);
    assert.equal(game.toPlay, position.toPlay, game.id);
    if (game.status === 'scoring') assert.equal(game.consecutivePasses, 2, game.id);
    if (!game.captureTarget) continue;
    const winner = position.captures.B >= game.captureTarget ? 'B+C'
      : position.captures.W >= game.captureTarget ? 'W+C' : null;
    assert.equal(game.result, winner, game.id);
  }
});

test('the ko game really contains a ko that may not be taken back at once', () => {
  const { game } = byId('after-22-ko-fight');
  const beforeRetake = replayMoves(9, game.moves.slice(0, 8));
  const retake = game.moves[10] as GameMove;
  assert.throws(() => applyMove(beforeRetake, retake), /ko/i);
  assert.equal(replayMoves(9, game.moves.slice(0, 11)).captures.B, 1);
});

test('the requested shapes and unfinished states are all present', () => {
  const games = corpus.map((e) => e.game);
  const has = (why: string, ok: (g: Record<string, any>) => boolean) =>
    assert.ok(games.some(ok), why);
  has('active, 0 moves', (g) => g.status === 'active' && g.moves.length === 0);
  has('active, Black asked to end', (g) => g.endRequestedBy === 'B' && g.endRequestUnfinished);
  has('active, clock started long ago', (g) => g.status === 'active' && g.clock?.lastMoveAtMs > 0);
  has('scoring, one agreed', (g) => g.scoring?.blackAgreed && !g.scoring.whiteAgreed);
  has('scoring, dispute', (g) => g.status === 'scoring' && g.scoring.disputeRequested);
  has('early end, pending', (g) => g.endedEarlyUnfinished && g.result === 'Pending');
  has('early end, judged', (g) => g.endedEarlyUnfinished && g.judgedSummary);
  has('cancelled', (g) => g.status === 'cancelled');
  has('legacy', (g) => !('ruleset' in g) && !('captureTarget' in g) && !('schemaVersion' in g));
  has('HA[2]', (g) => g.handicap === 2);
  has('HA[4]', (g) => g.handicap === 4);
  has('Japanese rules', (g) => g.ruleset === 'japanese');
  has('200+ moves on 19x19', (g) => g.boardSize === 19 && g.moves.length >= 200);
  for (const result of ['B+C', 'W+C', 'B+R', 'W+R', 'B+T', 'W+T', 'Draw']) {
    has(result, (g) => g.result === result);
  }
  const resumed = byId('after-24-pass-resume').game;
  const firstPass = resumed.moves.findIndex((m: GameMove) => m.type === 'pass');
  assert.equal(resumed.moves[firstPass + 1].type, 'pass');
  assert.equal(resumed.moves[firstPass + 2].type, 'play');
});

test('the smoke batch is 8 games with an undecided and a very short one', () => {
  const batch = corpus.filter((e) => e.smokeReason);
  assert.equal(batch.length, 8);
  assert.ok(batch.some((e) => e.game.endedEarlyUnfinished && e.game.result === 'Pending'));
  assert.ok(batch.some((e) => e.game.moves.length > 0 && e.game.moves.length < 10));
  assert.match(batch.find((e) => e.game.result === 'Pending')!.sgf, /RE\[\?\]/);
});

test('the SGF folder is ignored by git', () => {
  const out = execFileSync('git', ['check-ignore', 'audit/e2e_sgf_corpus/manifest.json'], {
    encoding: 'utf8',
  });
  assert.match(out, /manifest\.json/);
});

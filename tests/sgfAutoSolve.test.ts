import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDraftFromSolvedCandidates,
  computeAutoFocusBox,
  extractCandidatesFromKataGo,
  parseUnansweredSgfItem,
  validatePvMoves,
} from '../src/lib/sgfAutoSolve.ts';
import type { LivePositionCheckResult } from '../src/services/positionCheckService.ts';

test('parseUnansweredSgfItem parses standard AB/AW tsumego with PL turn', () => {
  const sgf = '(;FF[4]GM[1]CA[UTF-8]SZ[9]GN[Corner Atari]PL[B]AB[cc][cd][dc]AW[cb][db]C[Black to capture])';
  const item = parseUnansweredSgfItem('01_corner_atari.sgf', sgf);
  assert.equal(item.boardSize, 9);
  assert.equal(item.title, 'Corner Atari');
  assert.equal(item.toPlay, 'B');
  assert.equal(item.stones.length, 5);
  assert.equal(item.comment, 'Black to capture');
  assert.equal(item.hasExistingBranches, false);
});

test('parseUnansweredSgfItem handles linear setup SGF with no AB/AW', () => {
  const sgf = '(;FF[4]GM[1]CA[UTF-8]SZ[9];B[cc];W[dd];B[cd])';
  const item = parseUnansweredSgfItem('linear_setup.sgf', sgf);
  assert.equal(item.stones.length, 3);
  assert.equal(item.toPlay, 'W');
});

test('validatePvMoves stops cleanly on illegal moves and preserves captures', () => {
  // 9x9: White at (0,0) surrounded by Black at (1,0), Black plays A8=(0,1) to capture A9=(0,0)
  const moves = validatePvMoves(
    9,
    [
      { x: 0, y: 0, color: 'W' },
      { x: 1, y: 0, color: 'B' },
    ],
    'B',
    ['A8', 'A9', 'B8'],
    10
  );
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0], { x: 0, y: 1, color: 'B' });
});

test('extractCandidatesFromKataGo classifies #1 and close #2 as right, large drop as wrong', () => {
  const stones = [
    { x: 2, y: 2, color: 'B' as const },
    { x: 3, y: 2, color: 'W' as const },
  ];
  const cands = extractCandidatesFromKataGo(9, stones, 'B', [
    { gtp: 'D6', x: 3, y: 3, winrate: 95.0, scoreLead: 12.0, pv: ['D6', 'E7', 'D8'] },
    { gtp: 'E7', x: 4, y: 2, winrate: 93.2, scoreLead: 11.1, pv: ['E7', 'D6'] },
    { gtp: 'C6', x: 2, y: 3, winrate: 42.0, scoreLead: -4.5, pv: ['C6', 'D6'] },
  ]);
  assert.equal(cands.length, 3);
  assert.equal(cands[0].outcome, 'right');
  assert.equal(cands[0].annotation, 'best');
  assert.equal(cands[1].outcome, 'right');
  assert.equal(cands[1].annotation, 'good');
  assert.equal(cands[2].outcome, 'wrong');
  assert.equal(cands[2].annotation, 'bad');
  assert.equal(cands[2].scoreDrop, 16.5);
});

test('buildDraftFromSolvedCandidates builds moves tree + rightMoves/wrongMoves + tight 19x19 focusBox', () => {
  const sgf = '(;FF[4]GM[1]CA[UTF-8]SZ[19]PL[B]AB[qd][pe][qe]AW[pd][pc][qc])';
  const item = parseUnansweredSgfItem('corner_life.sgf', sgf);
  const kataResult: LivePositionCheckResult = {
    blackWinrate: 88.5,
    blackScoreLead: 9.2,
    toPlay: 'B',
    bestMoves: [
      { gtp: 'S17', x: 17, y: 2, winrate: 92.4, scoreLead: 11.5, pv: ['S17', 'S18', 'R18'] },
      { gtp: 'O17', x: 13, y: 2, winrate: 55.0, scoreLead: 1.0, pv: ['O17', 'S17'] },
    ],
    ownershipMap: null,
    visits: 60,
    elapsedMs: 920,
    engine: 'cpu',
  };
  const cands = extractCandidatesFromKataGo(19, item.stones, 'B', kataResult.bestMoves);
  const draft = buildDraftFromSolvedCandidates({
    item,
    candidates: cands,
    kataResult,
    levels: ['15k-9k'],
    stage: '中盘',
    topics: ['死活'],
  });
  assert.equal(draft.rightMoves?.length, 1);
  assert.equal(draft.wrongMoves?.length, 1);
  assert.ok(draft.moves && draft.moves.length === 2);
  assert.ok(draft.focusBox);
  assert.ok(draft.focusBox!.minX >= 10);
  assert.equal(computeAutoFocusBox(9, item.stones), undefined);
});

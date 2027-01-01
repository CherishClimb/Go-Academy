import assert from 'node:assert/strict';
import test from 'node:test';
import { fromAcademyPuzzle, isPlayable, judgeStudentMove } from '../src/lib/warmupAdapter.ts';
import type { AuthorDraftPuzzle } from '../src/types/curriculum.ts';
import type { VariationMoveNode, VariationOutcome } from '../src/types/puzzle.ts';

const node = (
  color: 'B' | 'W', x: number, outcome?: VariationOutcome, children: VariationMoveNode[] = []
): VariationMoveNode => ({ color, x, y: 0, ...(outcome ? { outcome } : {}), children });

const puzzle = (moves: VariationMoveNode[], extra: Partial<AuthorDraftPuzzle> = {}): AuthorDraftPuzzle => ({
  id: 'p', title: 'P', boardSize: 9, toPlay: 'B', objective: '', stones: [{ x: 8, y: 8, color: 'W' }], moves, ...extra,
});

const judge = (p: AuthorDraftPuzzle, x: number) => {
  const warmup = fromAcademyPuzzle(p);
  return judgeStudentMove(warmup.unlistedPolicy, warmup.moves, x, 0).kind;
};

test('the rule for unlisted moves reaches the students', () => {
  const moves = [node('B', 1, 'right'), node('B', 2, 'wrong'), node('B', 3, 'unknown')];
  const at = (p: AuthorDraftPuzzle) => [1, 2, 3, 4].map((x) => judge(p, x));
  assert.deepEqual(at(puzzle(moves)), ['right', 'wrong', 'unconfirmed', 'wrong']);
  assert.deepEqual(at(puzzle(moves, { unlistedMoves: 'wrong' })), ['right', 'wrong', 'unconfirmed', 'wrong']);
  assert.deepEqual(at(puzzle(moves, { unlistedMoves: 'uncovered' })), ['right', 'wrong', 'unconfirmed', 'unconfirmed']);
});

test('a student is never led into an unconfirmed continuation', () => {
  const reply = (next: VariationMoveNode[], outcome: VariationOutcome = 'right') => node('W', 5, outcome, next);
  const after = (children: VariationMoveNode[]) =>
    fromAcademyPuzzle(puzzle([node('B', 1, 'right', children)])).moves[0].children;
  assert.deepEqual(after([reply([node('B', 6, 'unknown')], 'unknown')]), [], 'solved after the first move');
  assert.equal(after([reply([node('B', 6, 'unknown')])])[0].children.length, 0, 'solved after the reply');
  // Next to a confirmed continuation the unconfirmed one stays, to be answered with a notice.
  assert.equal(after([reply([node('B', 6, 'right'), node('B', 7, 'unknown')])])[0].children.length, 2);
});

test('problems without a confirmed answer are not handed out', () => {
  assert.equal(isPlayable(puzzle([node('B', 1, 'unknown'), node('B', 2, 'wrong')])), false);
  assert.equal(isPlayable(puzzle([node('B', 1, 'right')])), true);
  assert.equal(isPlayable(puzzle([], { rightMoves: [{ x: 1, y: 1 }] })), true);
  assert.equal(isPlayable(puzzle([])), false);
});

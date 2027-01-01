import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fromAcademyPuzzle, isPlayable, isSolvable, judgeStudentMove, parseUploadedWarmupJson, prepareForStudents, toStudentPuzzles,
} from '../src/lib/warmupAdapter.ts';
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
  // No confirmed solution there: only mistakes, or a pass that no button exists for.
  assert.equal(after([reply([node('B', 6, 'unknown'), node('B', 7, 'wrong')])])[0].children.length, 0);
  assert.equal(after([reply([{ color: 'B', pass: true, outcome: 'right', children: [] }])])[0].children.length, 0);
  // The same rule further down.
  const deep = after([reply([node('B', 6, 'right', [reply([node('B', 2, 'wrong')])])])]);
  assert.equal(deep[0].children[0].children[0].children.length, 0);
});

test('a refutation shows confirmed moves only and never turns into a solution', () => {
  const wrong = (children: VariationMoveNode[]) =>
    fromAcademyPuzzle(puzzle([node('B', 1, 'right'), node('B', 2, 'wrong', children)])).moves[1].children;
  assert.deepEqual(wrong([node('W', 5, 'unknown')]), []);
  const [reply] = wrong([node('W', 5, 'wrong', [node('B', 6, 'right'), node('B', 7, 'unknown'), node('B', 8, 'wrong')])]);
  assert.deepEqual(reply.children.map((n) => n.x), [8]);
});

test('moves without an outcome are right only where the puzzle says so', () => {
  assert.equal(judge(puzzle([node('B', 1, 'right'), node('B', 2)]), 2), 'unconfirmed');
  assert.equal(isPlayable(puzzle([node('B', 1, undefined, [node('W', 5, 'unknown')])])), false);
  // Older files: the answer list, or a mark at the end of the line.
  const listed = puzzle([node('B', 1), node('B', 2)], { rightMoves: [{ x: 1, y: 0 }], wrongMoves: [{ x: 2, y: 0 }] });
  assert.deepEqual([1, 2].map((x) => judge(listed, x)), ['right', 'wrong']);
  const leaf = puzzle([
    node('B', 1, undefined, [node('W', 5, undefined, [node('B', 6, 'right')])]),
    node('B', 2, undefined, [node('W', 5, undefined, [node('B', 7, 'wrong')])]),
  ]);
  assert.deepEqual([1, 2].map((x) => judge(leaf, x)), ['right', 'wrong']);
});

test('old answer lists beside a tree add no second solution', () => {
  const stale = { rightMoves: [{ x: 3, y: 0 }], wrongMoves: [{ x: 4, y: 0 }] };
  const at = (extra: Partial<AuthorDraftPuzzle>) =>
    [3, 4, 5].map((x) => judge(puzzle([node('B', 5, 'right')], { ...stale, ...extra }), x));
  assert.deepEqual(at({}), ['unconfirmed', 'wrong', 'right']);
  assert.deepEqual(at({ unlistedMoves: 'uncovered' }), ['unconfirmed', 'unconfirmed', 'right']);
});

test('a puzzle with two contradicting trees is not graded until a teacher has chosen', () => {
  const two = {
    ...puzzle([node('B', 1, 'right', [node('W', 5, 'right', [node('B', 6, 'right')])])], { rightMoves: [{ x: 1, y: 0 }] }),
    otherMoves: [node('B', 1, 'right')],
  };
  assert.deepEqual([isPlayable(two), judge(two, 1), judge(two, 2)], [false, 'unconfirmed', 'unconfirmed']);
  assert.equal(toStudentPuzzles([two, puzzle([node('B', 1, 'right')])]).length, 1);
});

test('uploaded and already running sets follow the same rules as the pool', () => {
  const pass = { color: 'B' as const, pass: true, outcome: 'right' as const, children: [] };
  const raw = [
    { id: 'a', boardSize: 9, toPlay: 'B', moves: [node('B', 1, 'right', [node('W', 5, 'unknown')])] },
    { id: 'b', boardSize: 9, toPlay: 'B', moves: [node('B', 1, 'unknown')] },
    { id: 'c', boardSize: 9, toPlay: 'B', moves: [pass] },
  ];
  const { puzzles, skipped } = parseUploadedWarmupJson(JSON.stringify(raw));
  assert.deepEqual([puzzles.map((p) => p.id), skipped, puzzles[0].moves[0].children], [['a'], 2, []]);
  assert.throws(() => parseUploadedWarmupJson(JSON.stringify(raw.slice(1))), /confirmed answer/);
  // A set stored by an earlier version; preparing it twice changes nothing.
  const old = { ...puzzles[0], moves: raw[0].moves as typeof puzzles[0]['moves'] };
  const once = prepareForStudents(old);
  assert.deepEqual([once.moves[0].children, prepareForStudents(once)], [[], once]);
  assert.equal(isSolvable(prepareForStudents({ ...old, moves: [pass] })), false);
});

test('problems without a confirmed answer are not handed out', () => {
  assert.equal(isPlayable(puzzle([node('B', 1, 'unknown'), node('B', 2, 'wrong')])), false);
  assert.equal(isPlayable(puzzle([node('B', 1, 'right')])), true);
  assert.equal(isPlayable(puzzle([], { rightMoves: [{ x: 1, y: 1 }] })), true);
  assert.equal(isPlayable(puzzle([])), false);
});

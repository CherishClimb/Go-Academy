import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bookVolumes,
  CLASSICAL_DAN,
  inBookOrder,
  levelsByPosition,
  levelsByVolume,
} from '../src/lib/bookLevels.ts';
import { latestRequest, positionInList } from '../src/lib/listBrowsing.ts';
import { buildPoolFields, REMOVE_FIELD } from '../src/lib/poolPayload.ts';
import {
  hasRightAnswer,
  mergeVariation,
  setBranchOutcome,
  withEditedTree,
} from '../src/lib/solvedTree.ts';
import { buildUnifiedMoveTree, deleteVariationBranch } from '../src/lib/variationTree.ts';
import type { AuthorDraftPuzzle } from '../src/types/curriculum.ts';
import type { GameMove } from '../src/lib/goEngine.ts';

const line = (...points: [number, number][]): GameMove[] =>
  points.map(([x, y], i) => ({ type: 'play', x, y, color: i % 2 === 0 ? 'B' : 'W' }));

const puzzle = (over: Partial<AuthorDraftPuzzle> = {}): AuthorDraftPuzzle =>
  ({
    id: 'book-guanzipu-0001',
    title: '官子谱上卷第1题',
    boardSize: 19,
    stones: [{ x: 3, y: 3, color: 'W' }],
    toPlay: 'B',
    objective: 'Black to play',
    levels: ['1d-3d'],
    ...over,
  }) as AuthorDraftPuzzle;

const points = (list: readonly unknown[] | undefined) =>
  (list ?? []).map((a) => `${(a as { x: number }).x},${(a as { y: number }).y}`);

test('preview: a new wrong line deep in a correct branch keeps the branch and its answer', () => {
  const start = mergeVariation([], line([0, 0], [1, 0], [2, 0]), 'right');
  const edited = withEditedTree(
    puzzle({ moves: start }),
    mergeVariation(start, line([0, 0], [1, 0], [5, 5]), 'wrong')
  );
  assert.deepEqual(points(edited.rightMoves), ['0,0']);
  assert.deepEqual(points(edited.wrongMoves), []);
  const thirdPly = edited.moves[0].children[0].children;
  assert.deepEqual(thirdPly.map((n) => n.outcome), ['right', 'wrong']);
});

test('preview: toggling a first move moves it between the answer lists and keeps other tags', () => {
  const tree = mergeVariation(mergeVariation([], line([0, 0]), 'right'), line([4, 4]), 'wrong');
  const edited = withEditedTree(puzzle({ moves: tree, topic: ['手筋'] }), setBranchOutcome(tree, [1], 'right'));
  assert.deepEqual(points(edited.rightMoves), ['0,0', '4,4']);
  assert.deepEqual(points(edited.wrongMoves), []);
  assert.deepEqual(edited.topic, ['手筋']);
  assert.equal(tree[1].outcome, 'wrong', 'the tree that undo restores must be unchanged');
});

test('preview: an automatic note that says the opposite disappears, a teacher note stays', () => {
  const note = (comment: string) => [{ ...mergeVariation([], line([0, 0]), 'wrong')[0], comment }];
  const after = (comment: string) => setBranchOutcome(note(comment), [0], 'right')[0].comment;
  assert.equal(after('错解 A（对手应 C3，亏 3.0 目）'), undefined);
  assert.equal(after('Wrong B (loses 3.0 points)'), undefined);
  assert.equal(after('错解 看似可行，其实缺一气'), '错解 看似可行，其实缺一气');
  assert.equal(after('Wrong Answers often start here'), 'Wrong Answers often start here');
  // The same when a correct line is added through a move marked wrong.
  const upgraded = mergeVariation(note('错解 A'), line([0, 0], [1, 0], [2, 0]), 'right');
  assert.equal(upgraded[0].outcome, 'right');
  assert.equal(upgraded[0].comment, undefined);
});

test('preview: deleting the last branch clears every stored answer', () => {
  const tree = mergeVariation([], line([0, 0], [1, 0]), 'right');
  const roots = deleteVariationBranch(tree, [0]);
  assert.equal(hasRightAnswer(roots), false);
  const { fields } = buildPoolFields(withEditedTree(puzzle({ moves: tree, rightMoves: [{ x: 0, y: 0 }] }), roots));
  assert.equal(fields.moves, REMOVE_FIELD);
  assert.equal(fields.movesJson, REMOVE_FIELD);
  assert.deepEqual(fields.rightMoves, []);
  assert.deepEqual(fields.wrongMoves, []);
});

test('preview: an old puzzle without a tree keeps its other answers when one is edited', () => {
  const old = puzzle({
    rightMoves: [{ x: 0, y: 0, note: 'Kill' }],
    wrongMoves: [{ x: 4, y: 4 }, { x: 5, y: 5 }],
  });
  const tree = buildUnifiedMoveTree(old);
  const edited = withEditedTree(old, setBranchOutcome(tree, [2], 'right'));
  assert.deepEqual(points(edited.rightMoves), ['0,0', '5,5']);
  assert.deepEqual(points(edited.wrongMoves), ['4,4']);
  assert.equal(edited.moves[0].comment, 'Kill');
});

test('preview: next and previous skip nothing when the open puzzle leaves the filter', () => {
  const ids = ['a', 'b', 'c', 'd'];
  assert.deepEqual(positionInList(ids, 'b', 0), { index: 1, previousId: 'a', nextId: 'c' });
  assert.deepEqual(positionInList(ids, 'a', 0), { index: 0, previousId: null, nextId: 'b' });
  assert.deepEqual(positionInList(ids, 'd', 0), { index: 3, previousId: 'c', nextId: null });
  // 'b' was re-tagged and is gone: next is the puzzle that took its place.
  assert.deepEqual(positionInList(['a', 'c', 'd'], 'b', 1), { index: -1, previousId: 'a', nextId: 'c' });
  assert.deepEqual(positionInList(['a', 'b', 'c'], 'd', 3), { index: -1, previousId: 'c', nextId: null });
  assert.deepEqual(positionInList([], 'a', 5), { index: -1, previousId: null, nextId: null });
});

test('a slow old pool request cannot replace a newer result', async () => {
  const begin = latestRequest();
  let shown = '';
  const load = async (name: string, ms: number) => {
    const isNewest = begin();
    await new Promise((r) => setTimeout(r, ms));
    if (isNewest()) shown = name;
  };
  await Promise.all([load('old filter', 30), load('new filter', 5)]);
  assert.equal(shown, 'new filter');
});

const book = [
  ...Array.from({ length: 4 }, (_, i) => ({ id: `s${i}`, title: `官子谱上卷第${i + 1}题`, collectionIndex: i + 1 })),
  ...Array.from({ length: 4 }, (_, i) => ({ id: `z${i}`, title: `官子谱中卷第${i + 1}题`, collectionIndex: i + 5 })),
  ...Array.from({ length: 3 }, (_, i) => ({ id: `x${i}`, title: `官子谱下卷第${i + 1}题`, collectionIndex: i + 9 })),
  { id: 'extra', title: '附录', collectionIndex: 12 },
];

test('book levels by position follow the printed order, not the order of loading', () => {
  const shuffled = [...book].reverse();
  assert.deepEqual(inBookOrder(shuffled).map((p) => p.id), book.map((p) => p.id));
  const updates = levelsByPosition(shuffled, CLASSICAL_DAN);
  assert.equal(updates.length, 12);
  assert.deepEqual(updates.map((u) => u.levels[0]), [
    '3k-1k', '3k-1k', '3k-1k', '1d-3d', '1d-3d', '1d-3d',
    '1d-3d', '1d-3d', '1d-3d', '4d+', '4d+', '4d+',
  ]);
  // Ranking only the part on screen would have given problem 9 the lowest level.
  assert.equal(levelsByPosition(book.slice(8), CLASSICAL_DAN)[0].levels[0], '3k-1k');
  assert.deepEqual(levelsByPosition([], CLASSICAL_DAN), []);
});

test('book levels by volume cover 上/中/下卷 and 第N卷, and leave the rest alone', () => {
  const { volumes, withoutVolume } = bookVolumes(book, '官子谱');
  assert.deepEqual(volumes.map((v) => [v.key, v.count]), [['上卷', 4], ['中卷', 4], ['下卷', 3]]);
  assert.equal(withoutVolume, 1);
  const chosen = volumes.map((v) => (v.key === '中卷' ? { ...v, level: '4d+' as const } : v));
  const updates = levelsByVolume(book, chosen);
  assert.equal(updates.length, 11);
  assert.ok(!updates.some((u) => u.id === 'extra'));
  assert.deepEqual(updates.find((u) => u.id === 'z0')?.levels, ['4d+']);

  const numbered = ['第十卷 第1题', '第2卷 第1题', '第一卷 第1题'].map((title, i) => ({ id: `n${i}`, title }));
  const keys = bookVolumes(numbered, 'Test').volumes.map((v) => v.key);
  assert.deepEqual([...keys].sort(), ['第10卷', '第1卷', '第2卷']);
  assert.deepEqual(bookVolumes([{ id: 'a', title: 'Problem 5' }], 'Test'), { volumes: [], withoutVolume: 1 });
});

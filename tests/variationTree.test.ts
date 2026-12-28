import assert from 'node:assert/strict';
import test from 'node:test';
import {
  exportPuzzleToSgf,
  findPathForSequence,
  importSgfToPuzzleDraft,
  invertTreeColors,
  mergeSequenceIntoTree,
  setTreeNodeAnnotation,
} from '../src/lib/variationTree.ts';
import { exportDraftPack, parsePuzzlePack } from '../src/lib/packExport.ts';

test('setTreeNodeAnnotation auto-derives right/wrong outcomes from grouped tags', () => {
  const roots = mergeSequenceIntoTree(
    [],
    [
      { type: 'play', color: 'B', x: 3, y: 3 },
      { type: 'play', color: 'W', x: 4, y: 3 },
    ],
    { outcome: 'unknown', source: 'teacher' }
  );

  // Marking leaf with positive tag ("best") auto-sets leaf & ancestor to 'right'
  const bestTree = setTreeNodeAnnotation(roots, [0, 0], 'best', 'Sharp tesuji');
  assert.equal(bestTree[0].children[0].annotation, 'best');
  assert.equal(bestTree[0].children[0].outcome, 'right');
  assert.equal(bestTree[0].children[0].comment, 'Sharp tesuji');
  assert.equal(bestTree[0].outcome, 'right');

  // Marking leaf with negative tag ("blunder") auto-propagates 'wrong' up to root when no right child exists
  const blunderTree = setTreeNodeAnnotation(roots, [0, 0], 'blunder');
  assert.equal(blunderTree[0].children[0].annotation, 'blunder');
  assert.equal(blunderTree[0].children[0].outcome, 'wrong');
  assert.equal(blunderTree[0].outcome, 'wrong');
});

test('invertTreeColors flips stone colors, good_black <-> good_white, and winrates', () => {
  const roots = mergeSequenceIntoTree(
    [],
    [{ type: 'play', color: 'B', x: 2, y: 2 }],
    { annotation: 'good_black', blackWinrate: 72.5, blackScoreLead: 4.2 }
  );
  const flipped = invertTreeColors(roots);
  assert.equal(flipped[0].color, 'W');
  assert.equal(flipped[0].annotation, 'good_white');
  assert.equal(flipped[0].blackWinrate, 27.5);
  assert.equal(flipped[0].blackScoreLead, -4.2);
});

test('exportPuzzleToSgf and importSgfToPuzzleDraft round-trip stones, branches, and annotations', () => {
  let tree = mergeSequenceIntoTree(
    [],
    [
      { type: 'play', color: 'B', x: 3, y: 3 },
      { type: 'play', color: 'W', x: 4, y: 3 },
    ],
    { annotation: 'best', comment: 'Main line' }
  );
  tree = mergeSequenceIntoTree(
    tree,
    [{ type: 'play', color: 'B', x: 5, y: 5 }],
    { annotation: 'blunder', comment: 'Too slow' }
  );

  const sgf = exportPuzzleToSgf({
    title: 'MultiGo Test',
    objective: 'Black to live',
    boardSize: 9,
    toPlay: 'B',
    stones: [
      { x: 2, y: 2, color: 'B' },
      { x: 3, y: 2, color: 'W' },
    ],
    moves: tree,
  });

  assert.match(sgf, /PL\[B\]/);
  assert.match(sgf, /TE\[2\]/);
  assert.match(sgf, /BM\[2\]/);

  const imported = importSgfToPuzzleDraft(sgf, 'test.sgf', 'p-1');
  assert.equal(imported.boardSize, 9);
  assert.equal(imported.toPlay, 'B');
  assert.equal(imported.stones.length, 2);
  assert.equal(imported.moves?.length, 2);
  assert.equal(imported.rightMoves?.length, 1);
  assert.equal(imported.wrongMoves?.length, 1);

  const path = findPathForSequence(imported.moves!, [
    { type: 'play', color: 'B', x: 3, y: 3 },
    { type: 'play', color: 'W', x: 4, y: 3 },
  ]);
  assert.deepEqual(path, [0, 0]);
  assert.equal(imported.moves![0].children[0].annotation, 'best');
  assert.equal(imported.moves![1].annotation, 'blunder');

  // Verify packExport preserves annotation field across JSON export/import
  const packJson = exportDraftPack([imported]);
  const reparsed = parsePuzzlePack(packJson);
  assert.equal(reparsed.puzzles[0].moves?.[0].children[0].annotation, 'best');
  assert.equal(reparsed.puzzles[0].moves?.[1].annotation, 'blunder');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countVariationNodes,
  deleteVariationBranch,
  flattenVariationBranches,
  mergeSequenceIntoTree,
} from '../src/lib/variationTree.ts';
import { exportDraftPack, parsePuzzlePack } from '../src/lib/packExport.ts';

test('merges branching teacher variations at move 2 and move 3 without losing sibling paths', () => {
  // Branch 1: B D17 -> W B16 -> B E16 (right)
  let tree = mergeSequenceIntoTree(
    [],
    [
      { type: 'play', color: 'B', x: 3, y: 2 }, // D17
      { type: 'play', color: 'W', x: 1, y: 3 }, // B16
      { type: 'play', color: 'B', x: 4, y: 3 }, // E16
    ],
    { outcome: 'right', comment: '正解变化1', source: 'teacher' }
  );

  // Branch 2: B D17 -> W B16 -> B B15 (wrong follow-up under same prefix!)
  tree = mergeSequenceIntoTree(
    tree,
    [
      { type: 'play', color: 'B', x: 3, y: 2 }, // D17
      { type: 'play', color: 'W', x: 1, y: 3 }, // B16
      { type: 'play', color: 'B', x: 1, y: 4 }, // B15
    ],
    { outcome: 'wrong', comment: '失败图：被白冲断', source: 'teacher' }
  );

  // Branch 3: B D17 -> W E16 -> B C18 (alternate opponent resistance at move 2!)
  tree = mergeSequenceIntoTree(
    tree,
    [
      { type: 'play', color: 'B', x: 3, y: 2 }, // D17
      { type: 'play', color: 'W', x: 4, y: 3 }, // E16
      { type: 'play', color: 'B', x: 2, y: 1 }, // C18
    ],
    { outcome: 'right', comment: '正解变化2：白挤', source: 'teacher' }
  );

  // Shared root D17 stays 'right', total nodes = 1(D17) + 1(B16) + 2(E16,B15) + 1(E16w) + 1(C18) = 6
  assert.equal(tree.length, 1);
  assert.equal(tree[0].outcome, 'right');
  assert.equal(countVariationNodes(tree), 6);

  const branches = flattenVariationBranches(tree, 19);
  assert.equal(branches.length, 3);
  assert.deepEqual(branches[0].gtpMoves, ['D17', 'B16', 'E16']);
  assert.equal(branches[0].outcome, 'right');
  assert.deepEqual(branches[1].gtpMoves, ['D17', 'B16', 'B15']);
  assert.equal(branches[1].outcome, 'wrong');
  assert.deepEqual(branches[2].gtpMoves, ['D17', 'E16', 'C18']);
  assert.equal(branches[2].outcome, 'right');

  // Deleting branch 3 prunes both C18 and its now-empty parent E16(W), leaving 4 nodes
  const pruned = deleteVariationBranch(tree, branches[2].path);
  assert.equal(countVariationNodes(pruned), 4);
  assert.equal(flattenVariationBranches(pruned, 19).length, 2);
});

test('packExport round-trips puzzles with branching moves[] cleanly', () => {
  const tree = mergeSequenceIntoTree(
    [],
    [
      { type: 'play', color: 'B', x: 3, y: 2 },
      { type: 'play', color: 'W', x: 1, y: 3 },
    ],
    {
      outcome: 'right',
      comment: 'Corner tesuji',
      source: 'ai',
      blackWinrate: 64.5,
      blackScoreLead: 2.3,
    }
  );

  const json = exportDraftPack([
    {
      id: 'corner-001',
      title: 'Top-left corner fight',
      boardSize: 19,
      toPlay: 'B',
      objective: 'Find the best corner move',
      stones: [{ x: 2, y: 2, color: 'W' }],
      rightMoves: [{ x: 3, y: 2 }],
      moves: tree,
      focusBox: { minX: 0, maxX: 7, minY: 0, maxY: 7 },
    },
  ]);

  const parsed = parsePuzzlePack(json);
  assert.equal(parsed.puzzles.length, 1);
  assert.equal(parsed.puzzles[0].moves?.length, 1);
  assert.equal(parsed.puzzles[0].moves?.[0].children.length, 1);
  assert.equal(parsed.puzzles[0].moves?.[0].children[0].blackWinrate, 64.5);
  assert.equal(parsed.puzzles[0].moves?.[0].children[0].source, 'ai');
  assert.deepEqual(parsed.puzzles[0].focusBox, { minX: 0, maxX: 7, minY: 0, maxY: 7 });
});

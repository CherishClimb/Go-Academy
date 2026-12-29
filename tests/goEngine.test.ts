import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyMove, appendChildNode, createPosition, createRoot, getHandicapStones,
  getNodePosition, navigateToNode, normalizeTree, placeSetupStone, removeMarker,
  removeStone, replayMoves, setComment, setMarkers,
  type BoardPosition, type GameMove, type Point,
} from '../src/lib/goEngine.ts';

const play = (x: number, y: number, color: 'B' | 'W' = 'B'): GameMove => ({ type: 'play', color, x, y });
const p = (x: number, y: number): Point => ({ x, y });
function position(black: Point[], white: Point[], toPlay: 'B' | 'W' = 'B'): BoardPosition {
  const state = createPosition(9);
  for (const point of black) state.board[point.y][point.x] = 'B';
  for (const point of white) state.board[point.y][point.x] = 'W';
  state.toPlay = toPlay;
  return state;
}

test('captures a corner stone without mutating its input', () => {
  const before = position([p(1, 0)], [p(0, 0)]);
  const copy = structuredClone(before);
  const after = applyMove(before, play(0, 1));
  assert.equal(after.board[0][0], null);
  assert.equal(after.captures.B, 1);
  assert.deepEqual(before, copy);
});

test('captures an edge stone', () => {
  const after = applyMove(position([p(0, 0), p(2, 0)], [p(1, 0)]), play(1, 1));
  assert.equal(after.board[0][1], null);
  assert.equal(after.captures.B, 1);
});

test('captures an entire multi-stone group', () => {
  const after = applyMove(position([p(2, 0), p(0, 1)], [p(0, 0), p(1, 0)]), play(1, 1));
  assert.equal(after.board[0][0], null);
  assert.equal(after.board[0][1], null);
  assert.equal(after.captures.B, 2);
});

test('counts distinct liberties and retains a group with one remaining liberty', () => {
  const state = position([p(2, 0)], [p(0, 0), p(1, 0)]);
  const after = applyMove(state, play(1, 1));
  assert.equal(after.board[0][0], 'W');
  assert.equal(after.board[0][1], 'W');
  assert.equal(after.captures.B, 0);
});

test('rejects suicide, wrong turns, occupied points and invalid coordinates', () => {
  assert.throws(() => applyMove(position([], [p(1, 0), p(0, 1)]), play(0, 0)), /Suicide/);
  assert.throws(() => applyMove(createPosition(9), play(0, 0, 'W')), /Wrong player/);
  assert.throws(() => applyMove(position([p(0, 0)], []), play(0, 0)), /occupied/);
  for (const point of [p(-1, 0), p(9, 0), p(1.5, 0), p(0, NaN)]) {
    assert.throws(() => applyMove(createPosition(9), play(point.x, point.y)), /coordinates/);
  }
});

function koPosition() {
  return position([p(0, 1), p(1, 0), p(2, 1)], [p(1, 1), p(0, 2), p(2, 2), p(1, 3)]);
}

test('capture is allowed into a surrounded point; immediate ko recapture is rejected', () => {
  const after = applyMove(koPosition(), play(1, 2));
  assert.equal(after.board[1][1], null);
  assert.equal(after.board[2][1], 'B');
  assert.throws(() => applyMove(after, play(1, 1, 'W')), /Simple ko/);
});

test('ko recapture is legal after intervening moves', () => {
  let state = applyMove(koPosition(), play(1, 2));
  state = applyMove(state, play(8, 8, 'W'));
  state = applyMove(state, play(8, 7));
  state = applyMove(state, play(1, 1, 'W'));
  assert.equal(state.board[2][1], null);
  assert.equal(state.captures.W, 1);
});

test('pass lifts immediate ko and moves reset the consecutive pass count', () => {
  let state = applyMove(koPosition(), play(1, 2));
  state = applyMove(state, { type: 'pass', color: 'W' });
  state = applyMove(state, play(8, 8));
  assert.equal(state.consecutivePasses, 0);
  state = applyMove(state, play(1, 1, 'W'));
  assert.equal(state.board[2][1], null);
});

test('two consecutive passes end normal play', () => {
  const state = replayMoves(9, [{ type: 'pass', color: 'B' }, { type: 'pass', color: 'W' }]);
  assert.equal(state.finished, true);
  assert.equal(state.consecutivePasses, 2);
  assert.throws(() => applyMove(state, play(0, 0)), /ended/);

  // Resuming from scoring after two passes cleanly accepts subsequent play moves (Codex P1-01)
  const resumed = replayMoves(
    9,
    [{ type: 'pass', color: 'B' }, { type: 'pass', color: 'W' }, play(0, 0, 'B')],
    0,
    { allowResumeAfterPasses: true }
  );
  assert.equal(resumed.finished, false);
  assert.equal(resumed.consecutivePasses, 0);
  assert.equal(resumed.board[0][0], 'B');
});

test('standard handicap placements on all supported board sizes', () => {
  for (const size of [9, 13, 19] as const) {
    const max = size === 9 ? 5 : 9;
    assert.deepEqual(getHandicapStones(size, 0), []);
    assert.equal(createPosition(size).toPlay, 'B');
    for (let count = 2; count <= max; count++) {
      const stones = getHandicapStones(size, count);
      assert.equal(stones.length, count);
      assert.equal(new Set(stones.map(s => `${s.x},${s.y}`)).size, count);
      assert.equal(createPosition(size, count).toPlay, 'W');
      assert.equal(getNodePosition(createRoot(size, count)).toPlay, 'W');
      const middle = (size - 1) / 2;
      assert.equal(stones.some(s => s.x === middle && s.y === middle), [5, 7, 9].includes(count));
    }
    for (const invalid of [-1, 1, max + 1, 2.5, NaN]) assert.throws(() => getHandicapStones(size, invalid), /handicap/);
  }
  assert.deepEqual(getHandicapStones(19, 2), [p(15, 3), p(3, 15)]);
  assert.deepEqual(getHandicapStones(13, 2), [p(9, 3), p(3, 9)]);
  assert.deepEqual(getHandicapStones(9, 2), [p(6, 2), p(2, 6)]);
});

test('free setup placement replaces color and removal creates AE', () => {
  const original = createRoot(9);
  let tree = placeSetupStone(original, 'root', p(0, 0), 'B');
  tree = placeSetupStone(tree, 'root', p(0, 0), 'W');
  assert.equal(getNodePosition(tree).board[0][0], 'W');
  assert.equal(getNodePosition(original).board[0][0], null);
  tree = removeStone(tree, 'root', p(0, 0));
  assert.equal(getNodePosition(tree).board[0][0], null);
  assert.deepEqual(tree.nodes.root.setup?.AE, [p(0, 0)]);
});

test('setup child can remove a played stone without changing the parent', () => {
  let tree = appendChildNode(createRoot(9), 'root', { move: play(0, 0) });
  const moveId = tree.activeNodeId;
  assert.throws(() => removeStone(tree, moveId, p(0, 0)), /separate setup node/);
  tree = appendChildNode(tree, moveId, { setup: { AE: [p(0, 0)] } });
  assert.equal(getNodePosition(tree).board[0][0], null);
  assert.equal(getNodePosition(tree, moveId).board[0][0], 'B');
});

test('branches, deduplicates identical sibling moves and navigates independently', () => {
  let tree = appendChildNode(createRoot(9), 'root', { move: play(0, 0) });
  const first = tree.activeNodeId;
  tree = appendChildNode(tree, 'root', { move: play(1, 0) });
  const second = tree.activeNodeId;
  assert.notEqual(first, second);
  const count = Object.keys(tree.nodes).length;
  tree = appendChildNode(tree, 'root', { move: play(0, 0) });
  assert.equal(tree.activeNodeId, first);
  assert.equal(Object.keys(tree.nodes).length, count);
  assert.equal(getNodePosition(navigateToNode(tree, second)).board[0][0], null);
  assert.deepEqual(tree.nodes.root.children, [first, second]);
  assert.throws(() => navigateToNode(tree, 'missing'), /Missing/);
});

test('attaches/removes markers and updates comments immutably', () => {
  const root = createRoot(9);
  let tree = setMarkers(root, 'root', [{ ...p(0, 0), type: 'TR' }, { ...p(1, 1), type: 'LB', label: 'A' }]);
  tree = setComment(tree, 'root', 'first');
  tree = setComment(tree, 'root', 'updated');
  assert.equal(tree.nodes.root.comment, 'updated');
  assert.equal(root.nodes.root.comment, undefined);
  tree = removeMarker(tree, 'root', p(0, 0));
  assert.equal(tree.nodes.root.markers.length, 1);
  assert.throws(() => setMarkers(tree, 'root', [{ ...p(9, 0), type: 'CR' }]), /coordinates/);
});

test('rejects cyclic and unanchored overlay nodes', () => {
  const tree = createRoot(9);
  const rogue = { id: 'rogue', parentId: 'rogue', children: [], markers: [] };
  assert.throws(() => normalizeTree({ ...tree, nodes: { ...tree.nodes, rogue } }), /Cycle/);
  assert.throws(() => normalizeTree({ ...tree, nodes: { ...tree.nodes, rogue: { ...rogue, parentId: null } } }), /anchored/);
});

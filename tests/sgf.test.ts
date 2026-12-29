import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendChildNode, createRoot, getNodePosition, placeSetupStone, setComment, setMarkers,
} from '../src/lib/goEngine.ts';
import { exportGameToSgf, exportTreeToSgf, parseSgf } from '../src/lib/sgf.ts';

test('round-trips handicap, metadata, branches, markers, and escaped comments', () => {
  let tree = createRoot(13, 2);
  tree = setComment(tree, 'root', '含中文 \\ path ] bracket\nnew line');
  tree = setMarkers(tree, 'root', [
    { x: 0, y: 0, type: 'TR' }, { x: 1, y: 0, type: 'SQ' },
    { x: 2, y: 0, type: 'CR' }, { x: 3, y: 0, type: 'LB', label: 'A:B]\\' },
  ]);
  tree = appendChildNode(tree, 'root', { move: { type: 'play', color: 'W', x: 6, y: 6 } });
  const branch = tree.activeNodeId;
  tree = appendChildNode(tree, branch, { move: { type: 'play', color: 'B', x: 1, y: 1 } });
  tree = appendChildNode(tree, branch, { move: { type: 'pass', color: 'B' } });
  tree = appendChildNode(tree, tree.activeNodeId, { move: { type: 'play', color: 'W', x: 2, y: 2 } });
  const serialized = exportTreeToSgf(tree, { komi: 0.5, blackName: 'Black ]', whiteName: '白\\', result: 'W+R' });
  assert.match(serialized, /FF\[4\]GM\[1\]/);
  assert.match(serialized, /HA\[2\]/);
  const parsed = parseSgf(serialized);
  assert.deepEqual(parsed.metadata, { boardSize: 13, handicap: 2, komi: 0.5,
    blackName: 'Black ]', whiteName: '白\\', result: 'W+R' });
  assert.equal(parsed.tree.nodes.sgf0.comment, tree.nodes.root.comment);
  assert.deepEqual(parsed.tree.nodes.sgf0.markers, tree.nodes.root.markers);
  assert.equal(parsed.tree.nodes.sgf1.children.length, 2);
  assert.equal(exportTreeToSgf(parsed.tree, parsed.metadata), serialized);
  for (const id of Object.keys(parsed.tree.nodes)) getNodePosition(parsed.tree, id);
});

test('round-trips arbitrary setup stones, removals and unknown properties', () => {
  let tree = placeSetupStone(createRoot(9), 'root', { x: 0, y: 0 }, 'W');
  tree = appendChildNode(tree, 'root', { setup: { AB: [{ x: 1, y: 1 }], AE: [{ x: 0, y: 0 }] } });
  tree.nodes.root.sgfProperties = { XX: ['a]\\b'] };
  const parsed = parseSgf(exportTreeToSgf(tree));
  const final = getNodePosition(parsed.tree, 'sgf1');
  assert.equal(final.board[0][0], null);
  assert.equal(final.board[1][1], 'B');
  assert.deepEqual(parsed.tree.nodes.sgf0.sgfProperties, { XX: ['a]\\b'] });
});

test('exports a finished game with pass entries, ruleset, and names', () => {
  const sgf = exportGameToSgf({ boardSize: 9, handicap: 0, komi: 6.5, ruleset: 'japanese',
    blackName: 'B', whiteName: 'W', result: 'Finished (mutual pass)', moves: [
      { type: 'play', color: 'B', x: 0, y: 0 }, { type: 'pass', color: 'W' }, { type: 'pass', color: 'B' },
    ] });
  assert.match(sgf, /RU\[Japanese\]/);
  assert.match(sgf, /;W\[\];B\[\]/);
  assert.doesNotMatch(sgf, /HA\[0\]/);
  const parsed = parseSgf(sgf);
  assert.equal(getNodePosition(parsed.tree, 'sgf3').finished, true);
  assert.equal(parsed.metadata.result, 'Finished (mutual pass)');
});

test('exports and reimports a game resumed after two consecutive passes (Codex M1)', () => {
  const sgf = exportGameToSgf({
    boardSize: 9,
    handicap: 0,
    komi: 6.5,
    ruleset: 'chinese',
    blackName: 'Fox',
    whiteName: 'Bear',
    result: 'B+R',
    moves: [
      { type: 'pass', color: 'B' },
      { type: 'pass', color: 'W' },
      { type: 'play', color: 'B', x: 0, y: 0 },
    ],
  });
  assert.match(sgf, /;B\[\];W\[\];B\[aa\]/);
  const parsed = parseSgf(sgf);
  const pos = getNodePosition(parsed.tree, 'sgf3', {
    allowResumeAfterPasses: true,
  });
  assert.equal(pos.board[0][0], 'B');
  assert.equal(pos.finished, false);
});

test('accepts whitespace, rectangular point lists, legacy pass and soft line breaks', () => {
  const parsed = parseSgf(' ( ; SZ[9] AB[aa:bb] C[one\\\r\ntwo\r\nthree\tfour] ; B[tt] ) ');
  assert.equal(parsed.tree.nodes.sgf0.setup?.AB?.length, 4);
  assert.equal(parsed.tree.nodes.sgf0.comment, 'onetwo\nthree four');
  assert.deepEqual(parsed.tree.nodes.sgf1.move, { type: 'pass', color: 'B' });
});

test('preserves empty nodes and nested branches', () => {
  const parsed = parseSgf('(;SZ[9];(;B[aa];W[bb](;B[cc])(;B[dd]))(;B[ee]))');
  assert.equal(parsed.tree.nodes.sgf1.children.length, 2);
  assert.equal(parsed.tree.nodes.sgf3.children.length, 2);
  assert.equal(Object.keys(parseSgf(exportTreeToSgf(parsed.tree)).tree.nodes).length, 7);
});

test('reports malformed syntax, conflicting properties and unsupported inputs', () => {
  for (const text of ['', '()', '(;SZ[9]', '(;C[unterminated)', '(;SZ[9]SZ[13])',
    '(;SZ[9];B[aa]W[bb])', '(;SZ[9];B[aa]AB[bb])', '(;SZ[9];B[aa]PL[B])',
    '(;SZ[9];B[jj])', '(;SZ[10])', '(;GM[2])', '(;FF[3])', '(;CA[latin1])',
    '(;SZ[9]HA[1])', '(;SZ[9]HA[2])', '(;KM[NaN])', '(;SZ[9]AB[aa]AW[aa])',
    '(;SZ[9]LB[aa:])', '(;SZ[9]TR[bb:aa])', '(;SZ[9]TR[aa]SQ[aa])',
    '(;SZ[9])(;SZ[9])', '(;SZ[9];SZ[13])']) {
    assert.throws(() => parseSgf(text), undefined, text);
  }
});

test('parser enforces resource limits instead of overflowing on nested input', () => {
  assert.throws(() => parseSgf('(;'.repeat(131) + ')'.repeat(131)), /nesting limit/);
  assert.throws(() => parseSgf('(;SZ[9]' + ';'.repeat(2000) + ')'), /node limit/);
});

test('long linear teaching sequences export without recursive stack growth', () => {
  const tree = createRoot(9);
  let parentId = tree.rootNodeId;
  for (let index = 0; index < 1000; index++) {
    const id = `empty${index}`;
    tree.nodes[parentId].children.push(id);
    tree.nodes[id] = { id, parentId, children: [], markers: [], comment: `note ${index}` };
    parentId = id;
  }
  assert.equal(Object.keys(parseSgf(exportTreeToSgf(tree)).tree.nodes).length, 1001);
});

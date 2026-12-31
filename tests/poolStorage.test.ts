import assert from 'node:assert/strict';
import test from 'node:test';
import { createCheckpointStore, type CheckpointBackend } from '../src/lib/checkpointStore.ts';
import { normalizeDraftPuzzle, readPuzzleList } from '../src/lib/packExport.ts';
import {
  answerFields,
  buildPoolFields,
  commitBatches,
  describePoolSaveError,
  planPoolWrites,
  PoolSaveError,
  readStoredTree,
  REMOVE_FIELD,
  splitIntoBatches,
  treeDepth,
  withoutRemovals,
  type PoolFields,
} from '../src/lib/poolPayload.ts';
import { answersFromTree } from '../src/lib/solvedTree.ts';
import type { AuthorDraftPuzzle } from '../src/types/curriculum.ts';
import type { VariationMoveNode } from '../src/types/puzzle.ts';

/** A line of `plies` moves; `row` tells trees apart. */
function line(plies: number, row: number, outcome: 'right' | 'wrong' = 'right'): VariationMoveNode[] {
  let node: VariationMoveNode | null = null;
  for (let i = plies - 1; i >= 0; i -= 1) {
    node = { color: i % 2 ? 'W' : 'B', x: i, y: row, outcome, children: node ? [node] : [] };
  }
  return node ? [node] : [];
}

function puzzle(moves: VariationMoveNode[] | undefined, extra: Partial<AuthorDraftPuzzle> = {}): AuthorDraftPuzzle {
  return {
    id: 'book-x-0001', title: 'P1', boardSize: 19, toPlay: 'B', objective: '',
    stones: [{ x: 18, y: 18, color: 'W' }],
    ...(moves ? { moves, ...answersFromTree(19, moves) } : {}),
    ...extra,
  };
}

/** Behaves like Firestore's `set(…, { merge: true })`. */
function merge(doc: Record<string, unknown>, fields: PoolFields): Record<string, unknown> {
  const next = { ...doc };
  for (const [k, v] of Object.entries(fields)) {
    if (v === REMOVE_FIELD) delete next[k];
    else next[k] = v;
  }
  return JSON.parse(JSON.stringify(next));
}
const read = (doc: Record<string, unknown>) =>
  normalizeDraftPuzzle({ ...doc, moves: readStoredTree(doc) });

test('counterexample 2: 2 plies -> 10 plies -> 2 plies -> cleared always reads the latest tree', () => {
  let doc: Record<string, unknown> = { createdBy: 'someone' };
  for (const tree of [line(2, 1), line(10, 2), line(2, 3), line(9, 4), []]) {
    doc = merge(doc, buildPoolFields(puzzle(tree)).fields);
    const back = read(doc);
    assert.equal(treeDepth(back.moves ?? []), treeDepth(tree));
    assert.equal(back.moves?.[0]?.y, tree[0]?.y);
    assert.equal(back.rightMoves?.length, tree.length);
    assert.ok(!('moves' in doc && 'movesJson' in doc), 'never both fields');
  }
  assert.deepEqual([doc.rightMoves, doc.wrongMoves], [[], []]);
  assert.equal(doc.createdBy, 'someone');
});

test('syncing answers only keeps deep trees and never touches tags', () => {
  const stored = merge({}, buildPoolFields(puzzle(line(2, 1), { title: 'Teacher title' })).fields);
  const patch = answerFields(buildPoolFields(puzzle(line(12, 2))).fields);
  assert.deepEqual(Object.keys(patch).sort(), ['moves', 'movesJson', 'rightMoves', 'wrongMoves']);
  const back = read(merge(stored, patch));
  assert.equal(treeDepth(back.moves ?? []), 12);
  assert.equal(back.title, 'Teacher title');
});

test('a caller that knows nothing about the tree leaves the stored one alone', () => {
  const stored = merge({}, buildPoolFields(puzzle(line(10, 1))).fields);
  const { rightMoves: _r, wrongMoves: _w, ...unknown } = puzzle(undefined);
  const back = read(merge(stored, buildPoolFields({ ...unknown, title: 'Renamed' }).fields));
  assert.equal(back.title, 'Renamed');
  assert.equal(treeDepth(back.moves ?? []), 10);
  assert.equal(back.rightMoves?.length, 1);
});

test('documents that already hold two trees show the one their answers belong to', () => {
  const shallow = line(2, 1);
  const deep = line(10, 2);
  const both = { moves: shallow, movesJson: JSON.stringify(deep) };
  const y = (doc: Record<string, unknown>) => (readStoredTree(doc) as VariationMoveNode[])[0].y;
  assert.equal(y({ ...both, ...answersFromTree(19, deep) }), 2);
  assert.equal(y({ ...both, ...answersFromTree(19, shallow) }), 1);
  assert.equal(y({ moves: shallow, movesJson: 'broken' }), 1);
});

test('an import is checked completely before anything is written', () => {
  const huge = Array.from({ length: 4000 }, (_, i) => ({
    color: 'B' as const, x: i % 19, y: Math.floor(i / 19) % 19, comment: 'x'.repeat(300), children: [],
  }));
  const other = puzzle(line(2, 1), { id: 'taken' });
  const existing = new Map([
    ['taken', { boardSize: 19, stones: [{ x: 0, y: 0, color: 'B' }] }],
    // Same position, stones listed in another order: a normal update.
    ['known', { boardSize: 19, stones: [{ color: 'B', y: 2, x: 1 }, { color: 'W', y: 18, x: 18 }] }],
  ]);
  const known = puzzle(line(2, 1), { id: 'known', stones: [{ x: 18, y: 18, color: 'W' }, { x: 1, y: 2, color: 'B' }] });
  let error: unknown;
  try {
    planPoolWrites(
      [known, other, puzzle(line(1, 1), { id: 'big', moves: huge }), puzzle(line(1, 1), { id: 'known' }), puzzle(undefined, { id: 'bad', boardSize: 40 })],
      existing
    );
  } catch (err: unknown) {
    error = err;
  }
  assert.ok(error instanceof PoolSaveError);
  assert.deepEqual(error.problems.map((p) => [p.docId, p.reason]), [
    ['taken', 'different_position'], ['big', 'too_large'], ['known', 'duplicate_id'], ['bad', 'invalid'],
  ]);
  for (const locale of ['zh', 'en', 'de'] as const) assert.match(describePoolSaveError(error, locale), /taken/);

  const plan = planPoolWrites([known, puzzle(line(2, 1), { id: 'new' })], existing);
  assert.deepEqual(plan.map((w) => w.isNew), [false, true]);
  // Who created a puzzle and when is never part of an update.
  assert.ok(!('createdBy' in plan[0].fields) && !('createdAt' in plan[0].fields));
  assert.ok(!('movesJson' in withoutRemovals(plan[1].fields)));
});

test('a failing batch reports exactly what was saved and what was not', async () => {
  const writes = planPoolWrites(Array.from({ length: 25 }, (_, i) => puzzle(line(1, 1), { id: `p${i}` })), new Map());
  const batches = splitIntoBatches(writes, 10);
  assert.deepEqual(batches.map((b) => b.length), [10, 10, 5]);
  assert.equal(splitIntoBatches(writes, 250, writes[0].bytes * 3).every((b) => b.length <= 3), true);
  const progress: number[] = [];
  let calls = 0;
  await assert.rejects(
    commitBatches(batches, async () => { calls += 1; if (calls === 3) throw new Error('quota'); }, (n) => progress.push(n)),
    (err: unknown) => err instanceof PoolSaveError && err.savedCount === 20 && err.unsavedIds[0] === 'p20' && err.unsavedIds.length === 5
  );
  assert.deepEqual(progress, [10, 20]);
});

test('damaged review files never reach the UI', () => {
  const good = puzzle(line(2, 1));
  const { stones: _stones, ...noStones } = good;
  const res = readPuzzleList(JSON.stringify([noStones, null, good, good]));
  assert.equal(res.puzzles.length, 1);
  assert.deepEqual(res.invalid.map((i) => i.index), [1, 2, 4]);
  assert.throws(() => readPuzzleList(JSON.stringify([noStones])), /stones/);
  assert.throws(() => readPuzzleList('{"puzzles": 3}'), /expected an array/);
  assert.throws(() => readPuzzleList('[]'), /no puzzles/);
});

function memoryBackend(initial: unknown = null) {
  const state = { value: initial, failWrites: false, failClears: false };
  const backend: CheckpointBackend = {
    read: async () => state.value,
    write: async (v) => { if (state.failWrites) throw new Error('quota'); state.value = structuredClone(v); },
    clear: async () => { if (state.failClears) throw new Error('blocked'); state.value = null; },
  };
  return { state, backend };
}

test('counterexample 4: a failed IndexedDB write never brings the older state back', async () => {
  const idb = memoryBackend();
  const local = memoryBackend();
  const store = () => createCheckpointStore<{ v: string }>(idb.backend, local.backend, () => 1000);
  const first = store();
  const t1 = await first.save({ v: 'v1' });
  idb.state.failWrites = true;
  const t2 = await first.save({ v: 'v2' });
  assert.ok(t2! > t1!, 'strictly newer even with a frozen clock');
  // A new page load, with a clock that went backwards.
  const second = createCheckpointStore<{ v: string }>(idb.backend, local.backend, () => 5);
  assert.equal((await second.load())?.v, 'v2');
  idb.state.failWrites = false;
  await second.save({ v: 'v3' });
  assert.equal((await store().load())?.v, 'v3');
  assert.equal(local.state.value, null);

  local.state.failWrites = idb.state.failWrites = true;
  assert.equal(await second.save({ v: 'v4' }), null, 'a lost save is reported');
});

test('checkpoints from earlier versions load, and cleared ones stay cleared', async () => {
  const idb = memoryBackend({ v: 'old, without a time stamp' });
  const local = memoryBackend();
  const store = createCheckpointStore<{ v: string }>(idb.backend, local.backend);
  assert.equal((await store.load())?.v, 'old, without a time stamp');
  idb.state.failClears = true;
  await store.clear();
  assert.equal(await createCheckpointStore(idb.backend, local.backend).load(), null);
});

test('overlapping saves are written in order', async () => {
  const idb = memoryBackend();
  const slowFirst: CheckpointBackend = {
    ...idb.backend,
    write: async (v) => {
      if ((v as { v: number }).v === 1) await new Promise((r) => setTimeout(r, 20));
      await idb.backend.write(v);
    },
  };
  const store = createCheckpointStore<{ v: number }>(slowFirst, memoryBackend().backend);
  await Promise.all([store.save({ v: 1 }), store.save({ v: 2 })]);
  assert.equal((await store.load())?.v, 2);
});

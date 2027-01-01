import assert from 'node:assert/strict';
import test from 'node:test';
import { createCheckpointStore, type CheckpointBackend } from '../src/lib/checkpointStore.ts';
import { normalizeDraftPuzzle, readPuzzleList } from '../src/lib/packExport.ts';
import {
  answerFields,
  answerUpdate,
  applyFields,
  buildPoolFields,
  commitBatches,
  describePoolSaveError,
  mergeFields,
  planPoolWrites,
  PoolConflictError,
  PoolSaveError,
  readStoredTrees,
  recheckWrites,
  REMOVE_FIELD,
  splitIntoBatches,
  tagUpdate,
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
  normalizeDraftPuzzle({ ...doc, moves: readStoredTrees(doc).tree });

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
  const y = (doc: Record<string, unknown>) => (readStoredTrees(doc).tree as VariationMoveNode[])[0].y;
  assert.equal(y({ ...both, ...answersFromTree(19, deep) }), 2);
  assert.equal(y({ ...both, ...answersFromTree(19, shallow) }), 1);
  assert.equal(y({ moves: shallow, movesJson: 'broken' }), 1);
  assert.equal(readStoredTrees({ ...both, ...answersFromTree(19, deep) }).other, undefined);
});

test('two stored trees with the same first moves are both offered, never silently chosen', () => {
  const old = line(10, 2);
  const current = structuredClone(line(3, 2));
  current[0].children[0].y = 7;
  const doc = { ...merge({}, buildPoolFields(puzzle(current)).fields), movesJson: JSON.stringify(old) };
  const { tree, other } = readStoredTrees(doc);
  assert.deepEqual([tree, other], [old, current]);
  // Keys in another order are no difference.
  const same = { ...doc, movesJson: JSON.stringify(current, ['y', 'x', 'outcome', 'color', 'children']) };
  assert.equal(readStoredTrees(same).other, undefined);
  // Saving either one leaves exactly one behind.
  const stored = read(doc);
  const after = merge(doc, answerUpdate(stored, { ...stored, moves: current }, stored));
  assert.deepEqual([readStoredTrees(after).other, treeDepth(read(after).moves ?? [])], [undefined, 3]);
});

test('clearing the tree clears the answers even if the caller still holds the old ones', () => {
  const stored = merge({}, buildPoolFields(puzzle(line(10, 1))).fields);
  const cleared = buildPoolFields({ ...puzzle(line(10, 1)), moves: [] }).fields;
  const back = read(merge(stored, cleared));
  assert.deepEqual([back.moves, back.rightMoves, back.wrongMoves], [undefined, [], []]);
});

test('answers without a tree neither hide behind an old tree nor contradict it', () => {
  const stored = merge({}, buildPoolFields(puzzle(line(10, 1))).fields);
  const pointsOnly = puzzle(undefined, { title: 'New', rightMoves: [{ x: 5, y: 5 }] });
  // Saved again from a game: the reviewed answers in the pool stay, all of them.
  const resaved = read(merge(stored, mergeFields(buildPoolFields(pointsOnly).fields, stored)));
  assert.deepEqual([resaved.title, resaved.rightMoves], ['New', stored.rightMoves]);
  // Imported as a pack: these are the answers now, so they become the tree.
  for (const moves of [undefined, []]) {
    const [imported] = readPuzzleList(JSON.stringify([{ ...pointsOnly, moves }])).puzzles;
    const back = read(merge(stored, mergeFields(buildPoolFields(imported).fields, stored)));
    assert.deepEqual(back.moves?.map((n) => [n.x, n.y, n.outcome]), [[5, 5, 'right']]);
  }
});

test('saving answers writes nothing else and refuses to overwrite newer ones', () => {
  const opened = read(merge({}, buildPoolFields(puzzle(line(2, 1))).fields));
  const edited = { ...opened, title: 'not meant to be saved', ...puzzle(line(12, 2)) };
  const patch = answerUpdate(opened, edited, opened);
  assert.deepEqual(Object.keys(patch).sort(), ['moves', 'movesJson', 'rightMoves', 'wrongMoves']);
  const conflict = (stored: AuthorDraftPuzzle | null, reason: string) =>
    assert.throws(
      () => answerUpdate(opened, edited, stored),
      (err: unknown) => err instanceof PoolConflictError && err.reason === reason
    );
  // Only a deep comment differs, and only the first moves are equal.
  const other = structuredClone(opened);
  other.moves![0].children[0].comment = 'by somebody else';
  conflict(other, 'changed');
  // Only the list of wrong answers, or only the second of two stored trees, differs.
  conflict({ ...opened, wrongMoves: [{ x: 9, y: 9 }] }, 'changed');
  conflict({ ...opened, otherMoves: line(3, 5) } as AuthorDraftPuzzle, 'changed');
  conflict({ ...opened, toPlay: 'W' }, 'replaced');
  conflict({ ...opened, stones: [{ x: 1, y: 1, color: 'W' }] }, 'replaced');
  conflict(null, 'deleted');
  // Another teacher's new tags are no conflict.
  assert.doesNotThrow(() => answerUpdate(opened, edited, { ...opened, stage: '布局', title: 'Renamed' }));
});

test('saving tags writes only the changed ones and really removes cleared ones', () => {
  const before = read(merge({}, buildPoolFields(
    puzzle(line(2, 1), { stage: '中盘', topic: ['死活'], explanation: 'old', levels: ['1d-3d'] })
  ).fields));
  const edited = { ...before, stage: undefined, explanation: undefined, objective: 'new', moves: [] };
  assert.deepEqual(tagUpdate(before, edited, before), { stage: REMOVE_FIELD, explanation: REMOVE_FIELD, objective: 'new' });
  assert.deepEqual(tagUpdate(before, { ...before }, before), {});

  const conflict = (stored: AuthorDraftPuzzle | null, reason: string) =>
    assert.throws(
      () => tagUpdate(before, edited, stored),
      (err: unknown) => err instanceof PoolConflictError && err.reason === reason
    );
  conflict(null, 'deleted');
  conflict({ ...before, toPlay: 'W' }, 'replaced');
  conflict({ ...before, stones: [{ x: 1, y: 1, color: 'W' }] }, 'replaced');
  conflict({ ...before, stage: '布局' }, 'tags');
  // Other tags and answers changed by somebody else, or the same change, are no conflict.
  for (const other of [{ topic: ['手筋'] }, { stage: undefined }, puzzle(line(4, 9))]) {
    assert.deepEqual(tagUpdate(before, edited, { ...before, ...other, ...{ id: before.id } } as AuthorDraftPuzzle).objective, 'new');
  }
});

test('undo starts from the version that was committed, not from what somebody saved afterwards', () => {
  const stored: Record<string, unknown> = merge({}, buildPoolFields(puzzle(line(2, 1))).fields);
  const a = read(stored);
  const b = { ...a, ...puzzle(line(3, 2)) };
  const committed = applyFields(stored, answerUpdate(a, b, a));
  assert.equal(read(committed).moves?.[0].y, 2);
  assert.ok(!Object.values(committed).includes(REMOVE_FIELD));
  // Somebody else saves C. Going back from B to A must notice it.
  const c = { ...a, ...puzzle(line(3, 3)) };
  assert.throws(() => answerUpdate(read(committed), a, c), PoolConflictError);
  assert.doesNotThrow(() => answerUpdate(read(committed), a, read(committed)));
});

test('whoever brings a tree replaces both answer lists', () => {
  const stored = merge({}, buildPoolFields(puzzle(undefined, {
    rightMoves: [{ x: 3, y: 0 }], wrongMoves: [{ x: 4, y: 0 }],
  })).fields);
  const only5: VariationMoveNode[] = [{ color: 'B', x: 5, y: 0, outcome: 'right', children: [] }];
  // An import with nothing but the tree, and an edit that still carries the old lists.
  const { rightMoves: _r, wrongMoves: _w, ...treeOnly } = puzzle(only5);
  for (const fields of [
    mergeFields(buildPoolFields(treeOnly).fields, stored),
    answerUpdate(read(stored), { ...read(stored), moves: only5 }, read(stored)),
  ]) {
    const back = read(merge(stored, fields));
    assert.deepEqual([back.rightMoves?.map((m) => 'x' in m && m.x), back.wrongMoves], [[5], []]);
  }
  // A first move the tree leaves open keeps the outcome from the list; engine figures survive.
  const open: VariationMoveNode[] = [{ color: 'B', x: 3, y: 0, children: [] }];
  const listed = buildPoolFields(puzzle(open, { rightMoves: [{ x: 3, y: 0, scoreLead: 2.5 }], wrongMoves: [] })).fields;
  assert.deepEqual(
    (listed.rightMoves as Array<{ x: number; scoreLead: number }>).map((m) => [m.x, m.scoreLead]), [[3, 2.5]]
  );
  assert.deepEqual(listed.moves, open, 'the tree itself is stored as it came');
});

test('the side to move belongs to the identity of a position', () => {
  const white = { ...puzzle(line(1, 1)), toPlay: 'W' as const, moves: [], rightMoves: [], wrongMoves: [] };
  assert.throws(
    () => planPoolWrites([white], new Map([['book-x-0001', puzzle(line(1, 1))]])),
    (err: unknown) => err instanceof PoolSaveError && err.problems[0].reason === 'different_position'
  );
});

test('a document created by somebody else during the import is noticed before writing', async () => {
  const plan = planPoolWrites(['a', 'b', 'c'].map((id) => puzzle(line(1, 1), { id })), new Map());
  const taken = new Map([['b', { ...puzzle(line(3, 1), { id: 'b' }) }]]);
  let error: unknown;
  try {
    await commitBatches(splitIntoBatches(plan, 1), async (batch) => void recheckWrites(batch, taken));
  } catch (err: unknown) {
    error = err;
  }
  assert.ok(error instanceof PoolSaveError);
  assert.deepEqual([error.savedCount, error.unsavedIds, error.problems.map((p) => p.docId)], [1, ['b', 'c'], ['b']]);
  // One document IS stored, so no language may claim that nothing was.
  assert.doesNotMatch(describePoolSaveError(error, 'zh'), /没有写入/);
  assert.doesNotMatch(describePoolSaveError(error, 'en'), /Nothing/);
  assert.doesNotMatch(describePoolSaveError(error, 'de'), /Nichts/);
});

test('an import neither brings back a deleted problem nor covers newer answers', () => {
  const stored: PoolFields = merge({ createdBy: 't' }, buildPoolFields(puzzle(line(2, 1), { id: 'a', stage: '中盘' })).fields);
  const before = new Map([['a', stored]]);
  const next = puzzle(line(3, 2), { id: 'a', stage: '中盘' });
  const plan = planPoolWrites([next], before);
  const now = (doc?: PoolFields) => () => recheckWrites(plan, new Map(doc ? [['a', doc]] : []));
  const meanwhile = (err: unknown) => err instanceof PoolSaveError && err.problems[0].reason === 'changed_meanwhile';
  assert.doesNotThrow(now(structuredClone(stored)));
  assert.throws(now(), meanwhile, 'deleted');
  assert.throws(now({ ...stored, ...withoutRemovals(answerFields(buildPoolFields(puzzle(line(2, 5))).fields)) }), meanwhile, 'new answers');
  assert.throws(now({ ...stored, toPlay: 'W' }), meanwhile, 'another position');
  assert.throws(now({ ...stored, stage: '布局' }), meanwhile, 'a tag this import would overwrite');
  // Bookkeeping and tags the import does not write are no conflict.
  assert.doesNotThrow(now({ ...stored, updatedBy: 'x', gameEvent: 'Cup' }));
  const answersOnly = planPoolWrites([next], before, (f, s) => mergeFields(answerFields(f), s));
  assert.deepEqual(Object.keys(answersOnly[0].fields).sort(), ['moves', 'movesJson', 'rightMoves', 'wrongMoves']);
  assert.doesNotThrow(() => recheckWrites(answersOnly, new Map([['a', { ...stored, stage: '布局' }]])));
});

test('an interrupted levelling says what to do, not "import again"', async () => {
  const ids = Array.from({ length: 5 }, (_, i) => ({ docId: `p${i}` }));
  let error: unknown;
  try {
    await commitBatches([ids.slice(0, 3), ids.slice(3)], async (b) => { if (b[0].docId === 'p3') throw new Error('offline'); }, undefined, 'level');
  } catch (err: unknown) {
    error = err;
  }
  assert.ok(error instanceof PoolSaveError && error.savedCount === 3 && error.unsavedIds.length === 2);
  assert.match(describePoolSaveError(error, 'zh'), /定级中断.*已更新 3 题.*2 题未更新/);
  assert.doesNotMatch(describePoolSaveError(error, 'en'), /[Ii]mport/);
  assert.doesNotMatch(describePoolSaveError(error, 'de'), /importieren/);
});

test('an import is checked completely before anything is written', () => {
  const huge = Array.from({ length: 4000 }, (_, i) => ({
    color: 'B' as const, x: i % 19, y: Math.floor(i / 19) % 19, comment: 'x'.repeat(300), children: [],
  }));
  const other = puzzle(line(2, 1), { id: 'taken' });
  const existing = new Map([
    ['taken', { boardSize: 19, toPlay: 'B', stones: [{ x: 0, y: 0, color: 'B' }] }],
    // Same position, stones listed in another order: a normal update.
    ['known', { boardSize: 19, toPlay: 'B', stones: [{ color: 'B', y: 2, x: 1 }, { color: 'W', y: 18, x: 18 }] }],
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

test('clearing reports whether an old copy can still come back', async () => {
  for (const [primaryFails, fallbackFails] of [[false, false], [true, false], [false, true]]) {
    const idb = memoryBackend({ v: 'old', savedAt: 5 });
    const local = memoryBackend({ v: 'older', savedAt: 4 });
    Object.assign(idb.state, { failClears: primaryFails, failWrites: primaryFails });
    Object.assign(local.state, { failClears: fallbackFails, failWrites: fallbackFails });
    const store = createCheckpointStore<{ v: string }>(idb.backend, local.backend);
    assert.equal(await store.clear(), true);
    assert.equal(await createCheckpointStore(idb.backend, local.backend).load(), null);
  }
  const broken = memoryBackend({ v: 'old' });
  Object.assign(broken.state, { failClears: true, failWrites: true });
  assert.equal(await createCheckpointStore(broken.backend, broken.backend).clear(), false);
});

test('work saved right after clearing is not taken for cleared', async () => {
  const idb = memoryBackend({ v: 'old' });
  idb.state.failClears = true;
  const local = memoryBackend();
  const store = createCheckpointStore<{ v: string }>(idb.backend, local.backend);
  await Promise.all([store.clear(), store.save({ v: 'new' })]);
  assert.equal((await createCheckpointStore<{ v: string }>(idb.backend, local.backend).load())?.v, 'new');
});

test('leaving the page keeps the newest work even while an older save is still running', async () => {
  const idb = memoryBackend();
  const local = memoryBackend();
  let finish = () => {};
  const stuck = new Promise<void>((resolve) => { finish = resolve; });
  let writes = 0;
  const slow: CheckpointBackend = {
    ...idb.backend,
    write: async (v) => { writes += 1; if (writes === 1) await stuck; else await new Promise(() => {}); await idb.backend.write(v); },
  };
  const store = createCheckpointStore<{ v: number }>(slow, local.backend);
  const first = store.save({ v: 1 });
  void store.saveBeforeLeaving({ v: 2 });
  assert.equal((local.state.value as { v: number }).v, 2, 'there at once');
  finish();
  await first;
  // The page is gone before the second write to IndexedDB finishes.
  assert.equal((await createCheckpointStore<{ v: number }>(idb.backend, local.backend).load())?.v, 2);
});

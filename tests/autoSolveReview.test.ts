import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canMarkHumanVerified,
  findNextUnverifiedId,
  matchesAutoSolveFilter,
  reconcileHumanVerified,
  selectBatchSolveTargets,
} from '../src/lib/autoSolveReview.ts';
import { normalizeDraftPuzzle } from '../src/lib/packExport.ts';
import { buildPoolFields } from '../src/lib/poolPayload.ts';
import {
  buildCollectionExport,
  buildFunWithTsumegoExport,
  parseCollectionExportJson,
  parseSolvedJsonForPoolImport,
  type CollectionBuildItemInput,
  type CollectionMetaInput,
} from '../src/lib/sgfAutoSolve.ts';
import type { VariationMoveNode } from '../src/types/puzzle.ts';

const RIGHT_TREE: VariationMoveNode[] = [
  {
    color: 'B',
    x: 2,
    y: 2,
    outcome: 'right',
    source: 'teacher',
    children: [],
  },
];

const WRONG_ONLY_TREE: VariationMoveNode[] = [
  {
    color: 'B',
    x: 3,
    y: 3,
    outcome: 'wrong',
    source: 'ai',
    children: [],
  },
];

const UNKNOWN_ONLY_TREE: VariationMoveNode[] = [
  {
    color: 'B',
    x: 4,
    y: 4,
    outcome: 'unknown',
    source: 'ai',
    children: [],
  },
];

const META: CollectionMetaInput = {
  id: 'guanzipu',
  title: '官子谱',
  author: '过百龄',
  description: '',
  licenseScope: 'public_domain_classical',
};

function sampleItem(
  index: number,
  moves: VariationMoveNode[],
  humanVerified?: boolean
): CollectionBuildItemInput {
  return {
    parsed: {
      id: `item-${index}`,
      fileName: `p${index}.sgf`,
      title: `官子谱 #${index}`,
      boardSize: 19,
      toPlay: 'B',
      stones: [
        { x: 3, y: 2, color: 'B' },
        { x: 2, y: 3, color: 'W' },
      ],
      comment: '黑先',
      hasExistingBranches: false,
      existingMoveCount: 0,
      rawSgf: '',
    },
    title: `官子谱 #${index}`,
    objective: '黑先',
    levels: ['1d-3d'],
    stage: '中盘',
    topics: ['死活'],
    kataResult: null,
    candidates: [],
    moves,
    collectionIndex: index,
    humanVerified,
  };
}

test('batch AI solve skips all humanVerified items while keeping unverified targets', () => {
  const queue = [
    { id: 'p1', humanVerified: true },
    { id: 'p2', humanVerified: false },
    { id: 'p3', humanVerified: true },
    { id: 'p4' },
  ];

  const mixed = selectBatchSolveTargets(
    queue,
    new Set(['p1', 'p2', 'p3']),
    queue[0]
  );
  assert.equal(mixed.mode, 'batch');
  assert.deepEqual(
    mixed.targets.map((x) => x.id),
    ['p2']
  );
  assert.deepEqual(
    mixed.skippedVerified.map((x) => x.id),
    ['p1', 'p3']
  );

  const allVerified = selectBatchSolveTargets(
    queue,
    new Set(['p1', 'p3']),
    queue[0]
  );
  assert.equal(allVerified.mode, 'batch');
  assert.deepEqual(allVerified.targets, []);
  assert.deepEqual(
    allVerified.skippedVerified.map((x) => x.id),
    ['p1', 'p3']
  );

  const singleVerified = selectBatchSolveTargets(queue, new Set(), queue[0]);
  assert.equal(singleVerified.mode, 'single');
  assert.deepEqual(
    singleVerified.targets.map((x) => x.id),
    ['p1']
  );
  assert.deepEqual(singleVerified.skippedVerified, []);
});

test('ADR-012 guard: cannot mark verified without a confirmed right answer and auto-clears on loss', () => {
  assert.equal(canMarkHumanVerified([]), false);
  assert.equal(canMarkHumanVerified(WRONG_ONLY_TREE), false);
  assert.equal(canMarkHumanVerified(UNKNOWN_ONLY_TREE), false);
  assert.equal(
    canMarkHumanVerified([{ color: 'B', pass: true, outcome: 'right', children: [] }]),
    false
  );
  assert.equal(canMarkHumanVerified(RIGHT_TREE), true);

  assert.equal(reconcileHumanVerified(true, RIGHT_TREE), true);
  assert.equal(reconcileHumanVerified(true, []), false);
  assert.equal(reconcileHumanVerified(true, WRONG_ONLY_TREE), false);
  assert.equal(reconcileHumanVerified(true, UNKNOWN_ONLY_TREE), false);
  assert.equal(reconcileHumanVerified(false, RIGHT_TREE), false);
  assert.equal(reconcileHumanVerified(undefined, RIGHT_TREE), false);
});

test('queue filters partition verified/unverified cleanly and next-unverified wraps cleanly', () => {
  const rows = [
    { id: 'a', status: 'solved' as const, humanVerified: true },
    { id: 'b', status: 'solved' as const, humanVerified: false },
    { id: 'c', status: 'pending' as const, humanVerified: false },
    { id: 'd', status: 'review' as const, humanVerified: false },
  ];

  const verified = rows.filter((r) =>
    matchesAutoSolveFilter({ ...r, filter: 'verified' })
  );
  const unverified = rows.filter((r) =>
    matchesAutoSolveFilter({ ...r, filter: 'unverified' })
  );
  assert.deepEqual(
    verified.map((r) => r.id),
    ['a']
  );
  assert.deepEqual(
    unverified.map((r) => r.id),
    ['b', 'c', 'd']
  );
  assert.equal(verified.length + unverified.length, rows.length);

  assert.equal(findNextUnverifiedId(rows, 'a'), 'b');
  assert.equal(findNextUnverifiedId(rows, 'd'), 'b');
  assert.equal(
    findNextUnverifiedId([{ id: 'a', humanVerified: true }], 'a'),
    null
  );
});

test('humanVerified round-trips across _progress.json, _tsumego.json, and pool import, rejecting forged flags on unsolved items', () => {
  const items = [
    sampleItem(1, RIGHT_TREE, true),
    sampleItem(2, RIGHT_TREE, false),
    // Adversarial: caller passed humanVerified: true on an unsolved item with no right move
    sampleItem(3, WRONG_ONLY_TREE, true),
  ];

  // 1) Progress JSON round-trip
  const progressPayload = buildCollectionExport({
    meta: META,
    items,
    onlySolved: false,
    locale: 'zh',
  });
  assert.equal(progressPayload.problems[0].humanVerified, true);
  assert.equal(progressPayload.problems[1].humanVerified, undefined);
  assert.equal(progressPayload.problems[2].humanVerified, undefined);

  // Tamper progress JSON to claim #3 (wrong-only) is humanVerified: true
  const tamperedRaw = JSON.parse(JSON.stringify(progressPayload));
  tamperedRaw.problems[2].humanVerified = true;

  const reparsedProgress = parseCollectionExportJson(JSON.stringify(tamperedRaw));
  assert.equal(reparsedProgress.problems[0].humanVerified, true);
  assert.equal(reparsedProgress.problems[1].humanVerified, undefined);
  assert.equal(reparsedProgress.problems[2].humanVerified, undefined);

  // 2) Native Fun with Tsumego JSON round-trip
  const { puzzles } = buildFunWithTsumegoExport({
    meta: META,
    items,
    locale: 'zh',
  });
  assert.equal(puzzles.length, 2);
  assert.equal(puzzles[0].academy?.humanVerified, true);
  assert.equal(puzzles[1].academy?.humanVerified, undefined);

  const reparsedNative = parseCollectionExportJson(JSON.stringify(puzzles));
  assert.equal(reparsedNative.problems[0].humanVerified, true);
  assert.equal(reparsedNative.problems[1].humanVerified, undefined);

  // 3) Pool import & Firestore payload normalization
  const poolImport = parseSolvedJsonForPoolImport(
    JSON.stringify(puzzles),
    'guanzipu_tsumego.json',
    'zh'
  );
  assert.ok(poolImport);
  assert.equal(poolImport.drafts.length, 2);
  assert.equal(poolImport.drafts[0].humanVerified, true);
  assert.equal(poolImport.drafts[1].humanVerified, undefined);

  const normalized = normalizeDraftPuzzle(poolImport.drafts[0]);
  assert.equal(normalized.humanVerified, true);
  const { fields } = buildPoolFields(poolImport.drafts[0]);
  assert.equal(fields.humanVerified, true);
});

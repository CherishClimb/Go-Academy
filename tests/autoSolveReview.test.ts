import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canMarkHumanVerified,
  findNextUnverifiedId,
  matchesAutoSolveFilter,
  matchesConfirmedBookAnswers,
  queuePageRows,
  sameReviewedAnswers,
  reconcileHumanVerified,
  selectBatchSolveTargets,
} from '../src/lib/autoSolveReview.ts';
import { normalizeDraftPuzzle } from '../src/lib/packExport.ts';
import { buildPoolFields } from '../src/lib/poolPayload.ts';
import {
  buildCollectionExport,
  buildFunWithTsumegoExport,
  parseCollectionExportJson,
  parseUnansweredSgfItem,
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

test('the 121-problem queue selects only the rendered page, including after a filter', () => {
  const rows = Array.from({ length: 121 }, (_, i) => ({ id: String(i + 1) }));
  const select = (page: number) => queuePageRows(rows, page).map((row) => row.id);
  assert.deepEqual([1, 2, 3].map((p) => select(p).length), [50, 50, 21]);
  assert.equal(select(1).at(-1), '50');
  assert.equal(select(2)[0], '51');
  assert.equal(select(3).at(-1), '121');
  const selection = new Set(select(1));
  assert.equal(rows.filter((r) => !selection.has(r.id)).length, 71);
  const filtered = rows.filter((_, i) => i % 2 === 0);
  assert.equal(queuePageRows(filtered, 2)[0].id, '101');
  assert.equal(queuePageRows(filtered, 2).length, 11);
});

function line(coords: string, outcome: VariationMoveNode['outcome'] = 'right'): VariationMoveNode {
  const [col, row, ...tail] = coords;
  return {
    color: 'B', x: col.charCodeAt(0) - 97, y: row.charCodeAt(0) - 97, outcome,
    children: tail.length ? [line(tail.join(''))] : [],
  };
}

function bookMatch(body: string, moves: VariationMoveNode[]) {
  const parsed = parseUnansweredSgfItem('book.sgf', `(;SZ[19]PL[B]AB[aa]AW[bb]${body})`);
  return matchesConfirmedBookAnswers({ parsed, moves });
}

test('one click requires an explicit book solution and every move in the correct color', () => {
  const book = ';B[gg]TE[1];W[hh];B[ii]C[RIGHT]';
  const answer = line('gghhii');
  answer.children[0].color = 'W';
  assert.ok(bookMatch(book, [answer]));
  assert.equal(bookMatch(book, [line('gg')]), false);
  assert.equal(bookMatch(book, [line('gghhii')]), false);
  assert.equal(bookMatch(';B[gg];W[hh];B[ii]', [answer]), false);
  assert.equal(bookMatch(';B[gg]IT[1]', [line('gg')]), false);
  assert.equal(bookMatch(';B[gg]TE[1]', [line('ggie')]), false);
  assert.equal(bookMatch(';B[gg]TE[1];W[];B[ii]', [line('gg')]), false);
  assert.equal(bookMatch(';B[gg]TE[1]', [line('gg', 'unknown')]), false);
  assert.equal(bookMatch(';B[gg]TE[1]', [line('gg'), line('jj', 'unknown')]), false);
  assert.equal(bookMatch(';B[gg]TE[1]', [line('gg'), line('jj')]), false);
  assert.equal(bookMatch(';B[gg]TE[1]', [line('gg'), line('jj', 'wrong')]), true);
  const different = structuredClone(answer);
  different.children[0].x = 15;
  assert.equal(bookMatch(book, [different]), false);
  const uncertain = structuredClone(answer);
  uncertain.children[0].outcome = 'unknown';
  assert.equal(bookMatch(book, [uncertain]), false);
});

test('every right branch must match, even after a shared first move, and previews cannot certify a book', () => {
  const book = '(;B[gg]TE[1])(;B[jj]TE[1])';
  assert.equal(bookMatch(book, [line('gg')]), false);
  assert.equal(bookMatch(book, [line('jj'), line('gg')]), true);
  const root = line('gg');
  const reply = (point: string) => ({ ...line(point), color: 'W' as const });
  root.children = [reply('hh'), reply('ii')];
  assert.equal(bookMatch(';B[gg]TE[1](;W[hh])(;W[ii])', [root]), true);
  assert.equal(bookMatch(';B[gg]TE[1](;W[hh])(;W[ii])(;W[jj])(;W[kk])', [root]), false);
  assert.equal(bookMatch(';B[gg]TE[1](;W[hh])(;W[ii])(;W[jj])(;W[kk])',
    [{ ...root, children: [...root.children, reply('jj')] }]), false);
});

test('a long or capped original cannot pass review on a matching preview', () => {
  const coords = Array.from({ length: 22 }, (_, i) =>
    String.fromCharCode(97 + (i % 19), 99 + Math.floor(i / 19))
  );
  const body = coords.map((pt, i) => ';' + (i % 2 ? 'W' : 'B') + '[' + pt + ']TE[1]').join('');
  const parsed = parseUnansweredSgfItem('long.sgf', '(;SZ[19]PL[B]AB[aa]AW[bb]' + body + ')');
  const branch = parsed.originalBranches![0];
  assert.ok(branch.moves.length < coords.length);
  const moves = branch.moves.reduceRight<VariationMoveNode[]>(
    (children, stone) => [{ ...stone, outcome: 'right', children }], []
  );
  assert.equal(matchesConfirmedBookAnswers({ parsed, moves }), false);
  const restored = { ...parsed, rawSgf: '', existingMoveCount: branch.moves.length };
  assert.equal(matchesConfirmedBookAnswers({ parsed: restored, moves }), false);
});

test('changing a continuation or judgment invalidates the review even with a surviving right move', () => {
  const roots = [line('gghhii'), line('jj')];
  assert.equal(sameReviewedAnswers(roots, structuredClone(roots)), true);
  assert.equal(sameReviewedAnswers(roots, [{ ...roots[0], comment: 'Teacher note' }, roots[1]]), true);
  assert.equal(sameReviewedAnswers(roots, [line('gghhkk'), line('jj')]), false);
  assert.equal(sameReviewedAnswers(roots, [line('gghhii', 'wrong'), line('jj')]), false);
  assert.equal(sameReviewedAnswers(roots, [line('jj')]), false);
});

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

import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeDraftPuzzle } from '../src/lib/packExport.ts';
import { resolveProblemId, toPoolProblemId } from '../src/lib/problemIdentity.ts';
import {
  buildCollectionExport,
  buildDraftFromSolvedCandidates,
  buildFunWithTsumegoExport,
  buildSolvedCollectionSgf,
  compareOriginalWithKataGo,
  extractVolumeKey,
  inferOriginalBranchOutcome,
  parseCollectionExportJson,
  parseSgfCollectionText,
  parseSolvedJsonForPoolImport,
  parseUnansweredSgfItem,
  readOriginalBranches,
  restoreAnswers,
  type CollectionBuildItemInput,
  type TsumegoCollectionProblemEntry,
} from '../src/lib/sgfAutoSolve.ts';
import {
  answersFromTree,
  candidatesFromTree,
  mergeTeacherLines,
  mergeVariation,
  promoteFirstMove,
  removeFirstMove,
  setFirstMoveOutcome,
} from '../src/lib/solvedTree.ts';
import { importIssueText, knownIssueText } from '../src/lib/importIssue.ts';
import { importSgfToPuzzleDraft } from '../src/lib/variationTree.ts';
import type { PuzzleLevel, VariationMoveNode } from '../src/types/puzzle.ts';

const node = (
  color: 'B' | 'W',
  x: number,
  y: number,
  outcome?: 'right' | 'wrong' | 'unknown',
  children: VariationMoveNode[] = [],
  extra: Partial<VariationMoveNode> = {}
): VariationMoveNode => ({ color, x, y, ...(outcome ? { outcome } : {}), ...extra, children });

const META = {
  id: 'guanzipu',
  title: '官子谱',
  author: '过百龄',
  description: '',
  licenseScope: 'public_domain_classical' as const,
};

function bookItem(
  col: string,
  moves: VariationMoveNode[],
  extra: Partial<CollectionBuildItemInput> = {}
): CollectionBuildItemInput {
  return {
    parsed: parseUnansweredSgfItem(`${col}.sgf`, `(;SZ[19]PL[B]AB[${col}a]AW[${col}b])`),
    title: `官子谱上卷第${col}题`,
    objective: '黑先',
    levels: ['1d-3d'],
    stage: '收官',
    topics: ['官子'],
    kataResult: null,
    candidates: [],
    moves,
    ...extra,
  };
}

/** Studio input from a parsed problem, as the resume button builds it. */
function resumed(p: TsumegoCollectionProblemEntry, collectionId: string): CollectionBuildItemInput {
  return {
    parsed: {
      id: p.id, fileName: p.fileName ?? '', title: p.title, boardSize: p.boardSize, stones: p.stones,
      toPlay: p.toPlay, comment: p.objective, hasExistingBranches: false, existingMoveCount: 0, rawSgf: '',
    },
    title: p.title, objective: p.objective, levels: p.levels, stage: p.stage, topics: p.topics,
    customFocusBox: p.focusBox ?? null, kataResult: null, candidates: p.candidates ?? [], moves: p.moves,
    unlistedMoves: p.unlistedMoves, collectionIndex: p.index, assignedId: { id: p.id, collectionId },
  };
}

test('counterexample 1: an unsolved first problem never shifts the IDs of the others', () => {
  const items = [bookItem('a', []), bookItem('b', [node('B', 5, 5, 'right')]), bookItem('c', [node('B', 6, 6, 'right')])];
  const progress = JSON.stringify(buildCollectionExport({ meta: META, items, onlySolved: false }));
  const solvedOnly = JSON.stringify(buildCollectionExport({ meta: META, items, onlySolved: true }));
  const native = JSON.stringify(buildFunWithTsumegoExport({ meta: META, items }).puzzles);
  const expected = [['book-guanzipu-0002', 2, 1], ['book-guanzipu-0003', 3, 2]];

  for (const [name, file] of Object.entries({ progress, solvedOnly, native })) {
    const pool = parseSolvedJsonForPoolImport(file, `${name}.json`);
    assert.deepEqual(
      pool?.drafts.map((d) => [d.id, d.collectionIndex, d.stones.find((s) => s.color === 'B')?.x]),
      expected,
      name
    );
    assert.equal(pool?.collectionId, 'guanzipu', name);
    assert.equal(pool?.collectionTitle, '官子谱', name);
    assert.equal(pool?.collectionAuthor, '过百龄', name);

    // Studio: load, export again in both formats, still the same IDs.
    const studio = parseCollectionExportJson(file);
    const again = studio.problems.map((p) => resumed(p, studio.meta.id));
    assert.deepEqual(
      buildFunWithTsumegoExport({ meta: studio.meta, items: again }).puzzles.map((p) => p.id),
      ['book-guanzipu-0002', 'book-guanzipu-0003'],
      name
    );
  }
  assert.equal(parseSolvedJsonForPoolImport(progress)?.skippedUnsolved, 1);
});

test('IDs of files exported by earlier versions still lead to the same pool documents', () => {
  const native = [2, 3].map((n) => ({
    id: `gokyo-shumyo-00${n}`, title: `problem ${n}`, source: 'Gokyo Shumyo (Hayashi Genbi)', comment: '',
    difficulty: 'hard', aiRank: '2d', boardSize: 19, playerToMove: 'B',
    blackStones: [[n, n]], whiteStones: [], moves: [node('B', 9, 9, 'right')], unlistedMoves: 'wrong',
  }));
  const pool = parseSolvedJsonForPoolImport(JSON.stringify(native));
  assert.equal(pool?.collectionId, 'gokyo-shumyo');
  assert.equal(pool?.collectionTitle, 'Gokyo Shumyo');
  assert.equal(pool?.collectionAuthor, 'Hayashi Genbi');
  assert.deepEqual(pool?.drafts.map((d) => d.id), ['book-gokyo-shumyo-0002', 'book-gokyo-shumyo-0003']);
  // IDs from elsewhere keep their own text; a deliberate rename of the book gives new ones.
  assert.equal(toPoolProblemId('ggg-easy-x7', 'GGG'), 'book-ggg-ggg-easy-x7');
  const assigned = { id: 'guanzipu-007', collectionId: 'guanzipu' };
  assert.equal(resolveProblemId(assigned, '官子谱', 7), 'book-官子谱-0007');
  assert.equal(resolveProblemId(assigned, 'guanzipu', 7), 'guanzipu-007');
});

test('counterexample 3: deep forks, unknown, pass, uncovered and beginner survive every path', () => {
  const tree = [
    node('B', 5, 5, 'right', [
      node('W', 5, 6, 'right', [
        node('B', 6, 6, 'right', [], { comment: 'main line' }),
        node('B', 7, 7, 'wrong', [], { comment: 'too slow' }),
        node('B', 8, 8, 'unknown'),
      ], { comment: 'only defence' }),
      { color: 'W', pass: true, outcome: 'right', children: [] },
    ], { comment: 'vital point', source: 'teacher' }),
    node('B', 9, 9, 'unknown'),
  ];
  const levels: PuzzleLevel[] = ['beginner', '15k-9k'];
  const items = [bookItem('a', tree, { levels, unlistedMoves: 'uncovered' })];
  const shape = (nodes: readonly VariationMoveNode[]): unknown =>
    nodes.map((n) => [n.color, n.pass ? 'pass' : `${n.x},${n.y}`, n.outcome, n.comment, shape(n.children)]);

  const native = buildFunWithTsumegoExport({ meta: META, items }).puzzles;
  assert.equal(native[0].aiRank, '20k');
  assert.equal(native[0].unlistedMoves, 'uncovered');
  const progress = buildCollectionExport({ meta: META, items, onlySolved: false });

  for (const file of [JSON.stringify(native), JSON.stringify(progress)]) {
    const studio = parseCollectionExportJson(file);
    assert.deepEqual(shape(studio.problems[0].moves), shape(tree));
    assert.deepEqual(studio.problems[0].levels, levels);
    assert.equal(studio.problems[0].stage, '收官');
    assert.equal(studio.problems[0].unlistedMoves, 'uncovered');

    const again = buildFunWithTsumegoExport({
      meta: studio.meta, items: studio.problems.map((p) => resumed(p, studio.meta.id)),
    }).puzzles;
    assert.deepEqual(again, native);

    const draft = parseSolvedJsonForPoolImport(file)!.drafts[0];
    const stored = normalizeDraftPuzzle(JSON.parse(JSON.stringify(draft)));
    assert.deepEqual(shape(stored.moves!), shape(tree));
    assert.deepEqual(stored.levels, levels);
    assert.equal(stored.unlistedMoves, 'uncovered');
    assert.equal(stored.licenseScope, 'public_domain_classical');
    assert.equal(stored.isOriginal, false);
    assert.equal(stored.rightMoves?.length, 1);
    assert.deepEqual(stored.wrongMoves, []);
  }
  // A file without our extra details still maps the rank back to beginner.
  const foreign = native.map(({ academy: _academy, ...p }) => p);
  assert.deepEqual(parseCollectionExportJson(JSON.stringify(foreign)).problems[0].levels, ['beginner']);
});

test('no figures are invented for lines nobody measured', () => {
  const file = JSON.stringify(buildFunWithTsumegoExport({
    meta: META, items: [bookItem('a', [node('B', 5, 5, 'right'), node('B', 6, 6, 'wrong')])],
  }).puzzles);
  for (const c of parseCollectionExportJson(file).problems[0].candidates!) {
    assert.deepEqual([c.winrate, c.scoreLead, c.scoreDrop], [undefined, undefined, undefined]);
  }
  // Figures made up by earlier versions are dropped, real ones are kept.
  const old = restoreAnswers(
    19,
    [node('B', 5, 5, 'right', [], { blackWinrate: 99, blackScoreLead: 12 }), node('B', 6, 6, 'wrong', [], { blackScoreLead: -3 })],
    [
      { id: 'manual-abc-F14', gtp: 'F14', x: 5, y: 5, winrate: 99, scoreLead: 12, scoreDrop: 0, outcome: 'right', pv: [], moves: [] },
      { id: 'cand-1-G13', gtp: 'G13', x: 6, y: 6, winrate: 30, scoreLead: -3, scoreDrop: 15, outcome: 'wrong', pv: [], moves: [] },
    ]
  );
  assert.equal(old.candidates[0].winrate, undefined);
  assert.equal(old.moves[0].blackWinrate, undefined);
  assert.equal(old.candidates[1].scoreLead, -3);
  assert.equal(old.candidates[1].scoreDrop, undefined);
});

test('counterexample 5: setup spread over several nodes is read completely', () => {
  const at = (sgf: string) => {
    const item = parseUnansweredSgfItem('x.sgf', sgf);
    return { item, stones: item.stones.map((s) => `${s.color}${s.x},${s.y}`).sort() };
  };
  assert.deepEqual(at('(;SZ[19]PL[B]AB[aa];AW[bb];B[cc])').stones, ['B0,0', 'W1,1']);
  assert.deepEqual(at('(;SZ[19];AB[aa];C[note];AW[bb];AE[aa]AB[dd]PL[W];W[cc])').stones, ['B3,3', 'W1,1']);
  // Flaws found in the real Guanzipu files 5.sgf and 360.sgf are repaired and reported.
  const twice = at('(;SZ[19]AW[aa][ie]AE[ie]AB[bb];W[da])');
  assert.deepEqual(twice.stones, ['B1,1', 'W0,0']);
  assert.equal(twice.item.warnings?.length, 1);
  const late = at('(;SZ[19]AW[aa]AB[bb];W[cc];B[dd]AW[ee])');
  assert.equal(late.item.originalBranches?.[0].moves.length, 2);
  assert.equal(late.item.warnings?.length, 1);
});

test('rules, komi and the side to move come from the file, and contradictions are reported', () => {
  const read = (sgf: string) => parseUnansweredSgfItem('x.sgf', sgf);
  const jp = read('(;SZ[19]RU[Japanese]KM[6.5]PL[B]AB[aa]AW[bb])');
  assert.deepEqual([jp.ruleset, jp.komi], ['japanese', 6.5]);
  const silent = read('(;SZ[19]AB[aa]AW[bb])');
  assert.deepEqual([silent.ruleset, silent.komi, silent.toPlay], [undefined, undefined, 'B']);
  assert.equal(read('(;SZ[19]KM[375]AB[aa]AW[bb])').komi, undefined);
  assert.equal(read('(;SZ[19]C[白先，活]AB[aa]AW[bb])').toPlay, 'W');
  assert.equal(read('(;SZ[19]C[White to play and live]AB[aa]AW[bb])').toPlay, 'W');
  // "黑先手" means Black keeps sente, not Black to play.
  assert.equal(read('(;SZ[19]C[结果黑先手]AB[aa]AW[bb];W[cc])').toPlay, 'W');
  const stale = read('(;SZ[19]PL[B]AB[aa]AW[bb];W[cc])');
  assert.deepEqual([stale.toPlay, stale.turnConflict], ['W', { stated: 'B', firstMove: 'W' }]);
  // A line that is not the answer does not outweigh the header.
  const failure = read('(;SZ[19]PL[W]AB[aa]AW[bb];B[cc]C[失败图])');
  assert.deepEqual([failure.toPlay, failure.turnConflict], ['W', { stated: 'W', firstMove: 'B' }]);
  assert.equal(read('(;SZ[19]PL[W]AB[aa]AW[bb];W[cc])').turnConflict, undefined);
});

test('a line is judged from the point of view of the side that solves the problem', () => {
  const judge = (comment: string, isFirstBranch = true, marks: Array<['B' | 'W', 'good' | 'bad']> = []) =>
    inferOriginalBranchOutcome({
      comment, solver: 'B', isFirstBranch,
      marks: marks.map(([color, m]) => ({ color, good: m === 'good', bad: m === 'bad' })),
    });
  assert.equal(judge('黑1错误，白2正着'), 'wrong');
  assert.equal(judge('白2妙手，黑死', false), 'unknown');
  assert.equal(judge('变化图'), 'unknown');
  assert.equal(judge('变化图：黑1错误'), 'wrong');
  assert.equal(judge('不是正解'), 'wrong');
  assert.equal(judge('not correct'), 'wrong');
  assert.equal(judge('正解：白若错误则黑活'), 'right');
  assert.equal(judge('', false, [['W', 'good']]), 'unknown');
  assert.equal(judge('', false, [['B', 'good']]), 'right');
  assert.equal(judge('', true, [['B', 'good'], ['W', 'good'], ['B', 'bad']]), 'wrong');
  assert.equal(judge('妙甚'), 'right');
});

test('book files report unreadable problems and keep the numbering of the others', () => {
  const book = `(;FF[4]GM[1]SZ[19]C[Book]
    (;C[p1]AB[aa]AW[bb])(;C[p2]AB[zz]AW[bb])(;C[only text])(;C[p4]AB[cc]AW[dd]))`;
  const res = parseSgfCollectionText('book.sgf', book);
  assert.deepEqual(res.items.map((i) => i.title), ['p1', 'p4']);
  assert.deepEqual(res.ordinals, [1, 4]);
  assert.equal(res.problemCount, 4);
  assert.deepEqual(res.failedChildren.map((f) => f.index), [2, 3]);
  const multi = parseSgfCollectionText('m.sgf', '(;SZ[19]AB[aa])(;SZ[7]AB[aa])(;SZ[19]AB[bb])');
  assert.deepEqual([multi.ordinals, multi.failedChildren.map((f) => f.index)], [[1, 3], [2]]);
});

test('malformed JSON gives a readable error, and one bad entry never blocks the rest', () => {
  const good = buildFunWithTsumegoExport({ meta: META, items: [bookItem('a', [node('B', 5, 5, 'right')])] }).puzzles[0];
  const { blackStones: _b, whiteStones: _w, ...noStones } = good;
  assert.throws(() => parseCollectionExportJson(JSON.stringify([noStones])), /Entry 1: blackStones and whiteStones are missing/);
  assert.throws(() => parseCollectionExportJson('[]'), /no problems/);
  assert.throws(() => parseCollectionExportJson('[null, 3]'), /Entry 1: not a problem object/);
  assert.throws(
    () => parseSolvedJsonForPoolImport(JSON.stringify([{ ...good, moves: [{ color: 'B', x: 40, y: 0, children: [] }] }])),
    /Entry 1: moves/
  );
  const mixed = parseSolvedJsonForPoolImport(JSON.stringify([
    noStones, good, { ...good }, { ...good, id: 'x', boardSize: 7 }, { ...good, id: 'y', moves: [node('B', 5, 5, 'wrong')] },
  ]))!;
  assert.equal(mixed.drafts.length, 1);
  assert.equal(mixed.skippedNoRight, 1);
  assert.deepEqual(mixed.invalid.map((e) => e.index).sort(), [1, 1, 4]);
});

test('a source that contradicts the problem titles is pointed out', () => {
  const items = ['a', 'b', 'c'].map((c) => bookItem(c, [node('B', 5, 5, 'right')]));
  const wrong = buildFunWithTsumegoExport({ meta: { ...META, id: 'lee', title: "Lee Chang-ho's Problems" }, items });
  assert.equal(parseSolvedJsonForPoolImport(JSON.stringify(wrong.puzzles))?.suspectedTitle, '官子谱');
  const fine = buildFunWithTsumegoExport({ meta: META, items });
  assert.equal(parseSolvedJsonForPoolImport(JSON.stringify(fine.puzzles))?.suspectedTitle, undefined);
});

test('volume names are found inside titles and with Chinese numerals', () => {
  assert.equal(extractVolumeKey('第2卷 第5题'), '第2卷');
  assert.equal(extractVolumeKey('官子谱第二卷第5题'), '第2卷');
  assert.equal(extractVolumeKey('第十二章'), '第12章');
  assert.equal(extractVolumeKey('vol3/012.sgf'), 'volume 3');
  assert.equal(extractVolumeKey('官子谱第5题'), null);
});

test('teacher edits change only the line they are meant for', () => {
  const start = [node('B', 5, 5, 'right', [node('W', 5, 6, 'right', [], { source: 'ai' })], { source: 'ai' }), node('B', 6, 6, 'wrong')];
  const line = (...pts: Array<[number, number]>) =>
    pts.map(([x, y], i) => ({ type: 'play' as const, x, y, color: i % 2 ? ('W' as const) : ('B' as const) }));

  // A wrong follow-up below a right first move leaves the first move right.
  const added = mergeVariation(start, line([5, 5], [7, 7], [8, 8]), 'wrong');
  assert.equal(added[0].outcome, 'right');
  assert.equal(added[0].children.length, 2);
  assert.equal(added[0].children[1].outcome, 'wrong');
  // Saving an existing line again with another verdict changes the verdict.
  assert.equal(mergeVariation(start, line([5, 5], [5, 6]), 'wrong')[0].children[0].outcome, 'wrong');

  const flipped = setFirstMoveOutcome(added, { x: 5, y: 5 }, 'wrong');
  assert.deepEqual([flipped[0].outcome, flipped[0].children[0].outcome], ['wrong', 'wrong']);
  assert.equal(start[0].outcome, 'right');
  assert.equal(promoteFirstMove(start, { x: 6, y: 6 })[0].x, 6);
  assert.equal(removeFirstMove(start, { x: 5, y: 5 }).length, 1);
  assert.equal(removeFirstMove(start, { x: 1, y: 1 }).length, 2);

  // A new engine run keeps what the teacher entered or judged.
  const fresh = [node('B', 9, 9, 'right', [], { source: 'ai' })];
  const kept = mergeTeacherLines(fresh, flipped, 19);
  assert.deepEqual(kept.map((n) => [n.x, n.outcome]), [[9, 'right'], [5, 'wrong']]);
  assert.deepEqual(mergeTeacherLines(fresh, [node('B', 1, 1, 'right', [], { source: 'ai' })], 19), fresh);
});

test('derived lists follow the tree, seen from the side to move', () => {
  const tree = [node('W', 5, 5, 'right', [node('B', 5, 6, 'right'), node('B', 5, 7, 'right')], { blackWinrate: 10, blackScoreLead: -4 }), node('W', 6, 6, 'unknown')];
  const [first, second] = candidatesFromTree(19, tree);
  assert.deepEqual([first.winrate, first.scoreLead, first.extraMoves?.length], [90, 4, 1]);
  assert.equal(second.outcome, 'unknown');
  const { rightMoves, wrongMoves } = answersFromTree(19, tree);
  assert.deepEqual([rightMoves.length, wrongMoves.length], [1, 0]);
  const draft = buildDraftFromSolvedCandidates({
    item: parseUnansweredSgfItem('x.sgf', '(;SZ[19]PL[W]AB[aa])'), candidates: [], moves: tree,
    levels: ['1d-3d'], stage: '中盘', topics: ['死活'],
  });
  assert.equal(draft.status, 'ready');
  // The explanation can reach students: no engine wording.
  assert.doesNotMatch(`${draft.explanation} ${draft.aiSummary}`, /AI|KataGo|GPU|CPU|\d+v/);
});

/** Exports one problem as SGF and reads it back. */
function viaSgf(moves: VariationMoveNode[]) {
  const item = bookItem('c', moves);
  const { sgf, count } = buildSolvedCollectionSgf({ meta: META, items: [item] });
  assert.equal(count, 1);
  return { sgf, back: parseUnansweredSgfItem('x.sgf', sgf) };
}

test('SGF export and import: an unconfirmed line in front is not promoted to the answer', () => {
  const { sgf, back } = viaSgf([
    node('B', 5, 5, 'unknown', [node('W', 6, 6, 'unknown')]),
    node('B', 7, 7, 'right', [node('W', 8, 8, 'right')]),
    node('B', 9, 9, 'wrong'),
  ]);
  assert.match(sgf, /C\[UNKNOWN/);
  assert.deepEqual(back.originalBranches?.map((b) => b.hintOutcome), ['unknown', 'right', 'wrong']);
  const verdict = (x: number) =>
    compareOriginalWithKataGo(back.originalBranches, [
      { id: 'a', gtp: '?', x, y: x, outcome: 'right', pv: [], moves: [] },
    ]).verdict;
  assert.deepEqual([verdict(7), verdict(5)], ['match', 'diff']);
  // Files exported before the UNKNOWN mark existed are recognised as ours as well.
  const older = parseUnansweredSgfItem('x.sgf', sgf.replace(/UNKNOWN( — )?/g, ''));
  assert.equal(older.originalBranches?.[0].hintOutcome, 'unknown');
  // Even when the file states no answer at all, unlike a printed book.
  const first = (app: string) =>
    parseUnansweredSgfItem('x.sgf', `(;SZ[19]${app}PL[B]AB[aa]AW[bb];B[cc])`).originalBranches?.[0].hintOutcome;
  assert.deepEqual([first('AP[FunWithGoAcademy:1.0]'), first('AP[MultiGo:4.4]')], ['unknown', 'right']);
});

test('SGF lines with a pass never turn into two moves of the same colour', () => {
  const pass = (color: 'B' | 'W', children: VariationMoveNode[]): VariationMoveNode => ({
    color, pass: true, outcome: 'right', children,
  });
  const { back } = viaSgf([node('B', 5, 5, 'right', [pass('W', [node('B', 6, 6, 'right')])])]);
  const [branch] = back.originalBranches ?? [];
  assert.deepEqual(branch.moves, [{ x: 5, y: 5, color: 'B' }]);
  assert.equal(branch.pv.at(-1), 'PASS');
  assert.equal(branch.hintOutcome, 'right');
});

test('an unconfirmed reply does not take back a confirmed first move', () => {
  const { sgf, back } = viaSgf([node('B', 4, 5, 'right', [node('W', 6, 5, 'unknown')])]);
  const [branch] = back.originalBranches ?? [];
  assert.deepEqual([branch.firstOutcome, branch.hintOutcome], ['right', 'unknown']);
  const right = { id: 'a', gtp: '?', x: 4, y: 5, outcome: 'right' as const, pv: [], moves: [] };
  assert.equal(compareOriginalWithKataGo(back.originalBranches, [right]).verdict, 'match');
  // The draft import keeps "unknown" too, instead of concluding it from the moves below.
  const open = importSgfToPuzzleDraft('(;SZ[19]AB[aa];B[cc]C[UNKNOWN];W[dd]TE[1])', 'x.sgf', 'x');
  assert.equal(open.moves?.[0].outcome, 'unknown');
  assert.equal(importSgfToPuzzleDraft(sgf, 'x.sgf', 'x').moves?.[0].outcome, 'right');
});

test('a line that starts with a pass is listed, and cannot match a stone', () => {
  const item = parseUnansweredSgfItem('x.sgf', '(;SZ[19]PL[B]AB[aa]AW[bb](;B[]C[正解])(;B[cc]BM[1]))');
  const [passed, other] = item.originalBranches ?? [];
  assert.deepEqual([passed.firstGtp, passed.firstX, passed.hintOutcome, other.hintOutcome], ['PASS', undefined, 'right', 'wrong']);
  const right = { id: 'a', gtp: '?', x: 2, y: 2, outcome: 'right' as const, pv: [], moves: [] };
  assert.equal(compareOriginalWithKataGo(item.originalBranches, [right]).verdict, 'diff');
  assert.equal(parseUnansweredSgfItem('x.sgf', '(;SZ[19]AB[aa];W[])').toPlay, 'W');
});

test('an answer the book never states is compared, but marked as assumed', () => {
  const compare = (sgf: string, outcome: 'right' | 'unknown' = 'right') => {
    const { originalBranches } = parseUnansweredSgfItem('x.sgf', sgf);
    const right = { id: 'a', gtp: '?', x: 6, y: 6, outcome, pv: [], moves: [] };
    const { verdict, assumed } = compareOriginalWithKataGo(originalBranches, [right]);
    return [verdict, assumed];
  };
  assert.deepEqual(compare('(;SZ[19]AB[aa];B[gg]C[?])'), ['match', true]);
  assert.deepEqual(compare('(;SZ[19]AB[aa];B[gg]TE[1])'), ['match', false]);
  // Nothing computed is confirmed, so there is nothing to compare with.
  assert.deepEqual(compare('(;SZ[19]AB[aa];B[gg]TE[1])', 'unknown'), ['none', false]);
  // Data saved by earlier versions does not say it; the comment does.
  const old = (comment: string) =>
    readOriginalBranches([{ label: '#1', firstGtp: 'G13', firstX: 6, firstY: 6, moves: [], pv: [], comment, hintOutcome: 'right' }])[0].assumed;
  assert.deepEqual([old('?'), old('正解')], [true, false]);
});

test('numbers already given out are found in the IDs when the file does not state them', () => {
  const file = (problems: object[], lastIndex?: number) =>
    parseCollectionExportJson(JSON.stringify({
      format: 'fun-with-tsumego-collection', collection: { id: 'abc', title: 'ABC', lastIndex }, problems,
    }));
  const problem = (extra: object) => ({
    title: 'T', boardSize: 9, toPlay: 'B', stones: [{ x: 0, y: 0, color: 'B' }], moves: [], ...extra,
  });
  const old = file([problem({ id: 'book-abc-0003', index: 3 }), problem({ id: 'book-abc-0004' })]);
  assert.deepEqual([old.problems.map((p) => p.index), old.lastIndex], [[3, 4], 4]);
  // The older ID format, a damaged entry, and a stated number all count; another book's ID does not.
  assert.equal(file([problem({ id: 'abc-007', index: 1 })]).lastIndex, 7);
  assert.equal(file([problem({ id: 'book-abc-0001', index: 1 }), { id: 'book-abc-0009' }]).lastIndex, 9);
  assert.equal(file([problem({ id: 'book-abc-0001', index: 1 })], 12).lastIndex, 12);
  assert.equal(file([problem({ id: 'book-other-0099', index: 2 })]).lastIndex, 2);
});

test('SGF export carries rules and komi', () => {
  const item = bookItem('c', [node('B', 5, 5, 'right')]);
  item.parsed = { ...item.parsed, ruleset: 'japanese', komi: 6.5 };
  const { sgf } = buildSolvedCollectionSgf({ meta: META, items: [item] });
  const back = parseUnansweredSgfItem('x.sgf', sgf);
  assert.deepEqual([back.ruleset, back.komi], ['japanese', 6.5]);
});

test('a book that names its answer further down has no answer in front', () => {
  const branches = (body: string) =>
    parseUnansweredSgfItem('x.sgf', `(;SZ[19]PL[B]AB[aa]AW[bb]${body})`).originalBranches;
  assert.deepEqual(branches('(;B[cc])(;B[dd]C[正解])')?.map((b) => b.hintOutcome), ['unknown', 'right']);
  assert.deepEqual(branches('(;B[cc])(;B[dd]C[失败图])')?.map((b) => b.hintOutcome), ['right', 'wrong']);
  const candidates = [{ id: 'a', gtp: '?', x: 4, y: 4, outcome: 'right' as const, pv: [], moves: [] }];
  const openOnly = branches('(;B[cc]C[变化图])(;B[dd]C[参考图])');
  assert.equal(compareOriginalWithKataGo(openOnly, candidates).verdict, 'none');
  assert.equal(compareOriginalWithKataGo(undefined, candidates).verdict, 'none');
});

test('analysed without a confirmed answer does not count as solved', () => {
  const items = [bookItem('c', [node('B', 5, 5, 'unknown')]), bookItem('d', [node('B', 5, 5, 'right')])];
  const progress = buildCollectionExport({ meta: META, items });
  assert.deepEqual(progress.problems.map((p) => p.status), ['pending', 'solved']);
  assert.equal(progress.collection.solvedCount, 1);
  const back = parseCollectionExportJson(JSON.stringify(progress));
  assert.deepEqual(back.problems.map((p) => [p.status, p.moves.length]), [['pending', 1], ['solved', 1]]);
});

test('the number of a removed last problem is remembered in the progress file', () => {
  const items = [bookItem('c', [], { collectionIndex: 1 }), bookItem('d', [], { collectionIndex: 2 })];
  const progress = buildCollectionExport({ meta: META, items, lastIndex: 3 });
  assert.equal(parseCollectionExportJson(JSON.stringify(progress)).lastIndex, 3);
  const older = JSON.parse(JSON.stringify(progress));
  delete older.collection.lastIndex;
  assert.equal(parseCollectionExportJson(JSON.stringify(older)).lastIndex, 2);
});

test('every reason for leaving out an entry exists in German and Chinese', () => {
  const good = JSON.parse(JSON.stringify(buildCollectionExport({ meta: META, items: [bookItem('c', [])] })));
  const [p] = good.problems;
  const bad = [
    7, { ...p, id: 'a', boardSize: 7 }, { ...p, id: 'b', stones: undefined }, { ...p, id: 'c', stones: [] },
    { ...p, id: 'd', stones: [{ x: 40, y: 0, color: 'B' }] }, { ...p, id: 'e', stones: [p.stones[0], p.stones[0]] },
    { ...p, id: 'f', toPlay: 'X' }, p,
  ];
  const { invalid } = parseCollectionExportJson(JSON.stringify({ ...good, problems: [p, ...bad] }));
  assert.equal(invalid.length, bad.length);
  for (const { reason } of invalid) {
    for (const locale of ['zh', 'de'] as const) {
      assert.notEqual(knownIssueText(reason, locale), null, reason);
      assert.notEqual(importIssueText(reason, locale), reason);
    }
    assert.equal(importIssueText(reason, 'en'), reason);
  }
  assert.match(importIssueText(new Error('puzzles[3].x: expected an integer'), 'de'), /^fehlerhafte Daten \(/);
  assert.equal(knownIssueText(new Error('permission-denied'), 'zh'), null);
});

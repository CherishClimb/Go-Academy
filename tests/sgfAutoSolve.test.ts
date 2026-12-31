import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCollectionExport,
  buildDraftFromSolvedCandidates,
  buildFunWithTsumegoExport,
  buildSolvedCollectionSgf,
  compareOriginalWithKataGo,
  compareSgfFileNames,
  computeAutoFocusBox,
  convertCollectionExportToFunWithTsumego,
  estimateKataGoDifficulty,
  extractCandidatesFromKataGo,
  extractVolumeKey,
  mapPuzzleLevelToTsumegoRank,
  parseCollectionExportJson,
  parseSgfCollectionText,
  parseSolvedJsonForPoolImport,
  parseUnansweredSgfItem,
  slugifyCollectionId,
  suggestLevelsForVolumes,
  validatePvMoves,
} from '../src/lib/sgfAutoSolve.ts';
import { classifyPoolSection, normalizeDraftPuzzle } from '../src/lib/packExport.ts';
import type { LivePositionCheckResult } from '../src/services/positionCheckService.ts';

test('parseUnansweredSgfItem parses standard AB/AW tsumego with PL turn', () => {
  const sgf = '(;FF[4]GM[1]CA[UTF-8]SZ[9]GN[Corner Atari]PL[B]AB[cc][cd][dc]AW[cb][db]C[Black to capture])';
  const item = parseUnansweredSgfItem('01_corner_atari.sgf', sgf);
  assert.equal(item.boardSize, 9);
  assert.equal(item.title, 'Corner Atari');
  assert.equal(item.toPlay, 'B');
  assert.equal(item.stones.length, 5);
  assert.equal(item.comment, 'Black to capture');
  assert.equal(item.hasExistingBranches, false);
});

test('parseUnansweredSgfItem handles linear setup SGF with no AB/AW', () => {
  const sgf = '(;FF[4]GM[1]CA[UTF-8]SZ[9];B[cc];W[dd];B[cd])';
  const item = parseUnansweredSgfItem('linear_setup.sgf', sgf);
  assert.equal(item.stones.length, 3);
  assert.equal(item.toPlay, 'W');
});

test('validatePvMoves stops cleanly on illegal moves and preserves captures', () => {
  // 9x9: White at (0,0) surrounded by Black at (1,0), Black plays A8=(0,1) to capture A9=(0,0)
  const moves = validatePvMoves(
    9,
    [
      { x: 0, y: 0, color: 'W' },
      { x: 1, y: 0, color: 'B' },
    ],
    'B',
    ['A8', 'A9', 'B8'],
    10
  );
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0], { x: 0, y: 1, color: 'B' });
});

test('extractCandidatesFromKataGo classifies #1 and close #2 as right, large drop as wrong', () => {
  const stones = [
    { x: 2, y: 2, color: 'B' as const },
    { x: 3, y: 2, color: 'W' as const },
  ];
  const cands = extractCandidatesFromKataGo(9, stones, 'B', [
    { gtp: 'D6', x: 3, y: 3, winrate: 95.0, scoreLead: 12.0, pv: ['D6', 'E7', 'D8'] },
    { gtp: 'E7', x: 4, y: 2, winrate: 93.2, scoreLead: 11.1, pv: ['E7', 'D6'] },
    { gtp: 'C6', x: 2, y: 3, winrate: 42.0, scoreLead: -4.5, pv: ['C6', 'D6'] },
  ]);
  assert.equal(cands.length, 3);
  assert.equal(cands[0].outcome, 'right');
  assert.equal(cands[0].annotation, 'best');
  assert.equal(cands[1].outcome, 'right');
  assert.equal(cands[1].annotation, 'good');
  assert.equal(cands[2].outcome, 'wrong');
  assert.equal(cands[2].annotation, 'bad');
  assert.equal(cands[2].scoreDrop, 16.5);
});

test('buildDraftFromSolvedCandidates builds moves tree + rightMoves/wrongMoves + tight 19x19 focusBox', () => {
  const sgf = '(;FF[4]GM[1]CA[UTF-8]SZ[19]PL[B]AB[qd][pe][qe]AW[pd][pc][qc])';
  const item = parseUnansweredSgfItem('corner_life.sgf', sgf);
  const kataResult: LivePositionCheckResult = {
    blackWinrate: 88.5,
    blackScoreLead: 9.2,
    toPlay: 'B',
    bestMoves: [
      { gtp: 'S17', x: 17, y: 2, winrate: 92.4, scoreLead: 11.5, pv: ['S17', 'S18', 'R18'] },
      { gtp: 'O17', x: 13, y: 2, winrate: 55.0, scoreLead: 1.0, pv: ['O17', 'S17'] },
    ],
    ownershipMap: null,
    visits: 60,
    elapsedMs: 920,
    engine: 'cpu',
  };
  const cands = extractCandidatesFromKataGo(19, item.stones, 'B', kataResult.bestMoves);
  const draft = buildDraftFromSolvedCandidates({
    item,
    candidates: cands,
    kataResult,
    levels: ['15k-9k'],
    stage: '中盘',
    topics: ['死活'],
  });
  assert.equal(draft.rightMoves?.length, 1);
  assert.equal(draft.wrongMoves?.length, 1);
  assert.ok(draft.moves && draft.moves.length === 2);
  assert.ok(draft.focusBox);
  assert.ok(draft.focusBox!.minX >= 10);
  assert.equal(computeAutoFocusBox(9, item.stones), undefined);
});

test('compareSgfFileNames naturally orders numbered classical book SGFs', () => {
  const files = ['guanzipu_100.sgf', 'guanzipu_2.sgf', 'guanzipu_10.sgf', 'guanzipu_1.sgf'];
  files.sort(compareSgfFileNames);
  assert.deepEqual(files, [
    'guanzipu_1.sgf',
    'guanzipu_2.sgf',
    'guanzipu_10.sgf',
    'guanzipu_100.sgf',
  ]);
  assert.equal(slugifyCollectionId('官子谱 Vol.1'), '官子谱-vol-1');
});

test('buildCollectionExport and parseCollectionExportJson round-trip non-original collection cleanly', () => {
  const sgf1 = '(;FF[4]GM[1]CA[UTF-8]SZ[19]PL[B]AB[qd][pe][qe]AW[pd][pc][qc])';
  const sgf2 = '(;FF[4]GM[1]CA[UTF-8]SZ[19]PL[W]AB[dd][dp]AW[pd][pp])';
  const item1 = parseUnansweredSgfItem('001.sgf', sgf1);
  const item2 = parseUnansweredSgfItem('002.sgf', sgf2);
  const kataResult: LivePositionCheckResult = {
    blackWinrate: 88.5,
    blackScoreLead: 9.2,
    toPlay: 'B',
    bestMoves: [
      { gtp: 'S17', x: 17, y: 2, winrate: 92.4, scoreLead: 11.5, pv: ['S17', 'S18', 'R18'] },
      { gtp: 'O17', x: 13, y: 2, winrate: 55.0, scoreLead: 1.0, pv: ['O17', 'S17'] },
    ],
    ownershipMap: null,
    visits: 220,
    elapsedMs: 420,
    engine: 'gpu',
  };
  const cands1 = extractCandidatesFromKataGo(19, item1.stones, 'B', kataResult.bestMoves);

  const exported = buildCollectionExport({
    meta: {
      id: 'guanzipu',
      title: '官子谱',
      author: '过百龄',
      description: '清代古典名谱',
      licenseScope: 'public_domain_classical',
    },
    items: [
      {
        parsed: item1,
        title: '官子谱 第1题',
        objective: '黑先',
        levels: ['1d-3d'],
        stage: '中盘',
        topics: ['手筋'],
        kataResult,
        candidates: cands1,
      },
      {
        parsed: item2,
        title: '官子谱 第2题',
        objective: '白先',
        levels: ['1d-3d'],
        stage: '中盘',
        topics: ['手筋'],
        kataResult: null,
        candidates: [],
      },
    ],
    onlySolved: false,
  });

  assert.equal(exported.isOriginal, false);
  assert.equal(exported.format, 'fun-with-tsumego-collection');
  assert.equal(exported.licenseScope, 'public_domain_classical');
  assert.equal(exported.collection.totalProblems, 2);
  assert.equal(exported.collection.solvedCount, 1);
  assert.equal(exported.problems[0].id, 'guanzipu-001');
  assert.equal(exported.problems[0].status, 'solved');
  assert.equal(exported.problems[1].status, 'pending');

  const reimported = parseCollectionExportJson(JSON.stringify(exported));
  assert.equal(reimported.meta.title, '官子谱');
  assert.equal(reimported.meta.author, '过百龄');
  assert.equal(reimported.problems.length, 2);
  assert.equal(reimported.problems[0].candidates?.length, 2);
  assert.equal(reimported.problems[1].status, 'pending');

  const solvedOnly = buildCollectionExport({
    meta: reimported.meta,
    items: [
      {
        parsed: item1,
        title: '官子谱 第1题',
        objective: '黑先',
        levels: ['1d-3d'],
        stage: '中盘',
        topics: ['手筋'],
        kataResult,
        candidates: cands1,
      },
      {
        parsed: item2,
        title: '官子谱 第2题',
        objective: '白先',
        levels: ['1d-3d'],
        stage: '中盘',
        topics: ['手筋'],
        kataResult: null,
        candidates: [],
      },
    ],
    onlySolved: true,
  });
  assert.equal(solvedOnly.problems.length, 1);
});

test('extractCandidatesFromKataGo & buildCollectionExport preserve dual-defense extraPvs and deepRefuted wrongs', () => {
  const sgf = '(;FF[4]GM[1]CA[UTF-8]SZ[19]PL[B]AB[qd][pe][qe]AW[pd][pc][qc])';
  const item = parseUnansweredSgfItem('001.sgf', sgf);
  const kataResult: LivePositionCheckResult = {
    blackWinrate: 88.5,
    blackScoreLead: 9.2,
    toPlay: 'B',
    bestMoves: [
      {
        gtp: 'S17',
        x: 17,
        y: 2,
        winrate: 94.0,
        scoreLead: 12.0,
        pv: ['S17', 'S18', 'R18'],
        extraPvs: [['S17', 'R18', 'S18']],
      },
      {
        gtp: 'O17',
        x: 13,
        y: 2,
        winrate: 36.0,
        scoreLead: -5.5,
        pv: ['O17', 'S17', 'S18', 'R18'],
        deepRefuted: true,
      },
    ],
    ownershipMap: null,
    visits: 450,
    elapsedMs: 1850,
    engine: 'gpu',
    localRestricted: true,
    treeExpanded: true,
  };

  const cands = extractCandidatesFromKataGo(19, item.stones, 'B', kataResult.bestMoves);
  assert.equal(cands[0].extraMoves?.length, 1);
  assert.equal(cands[1].deepRefuted, true);

  const exported = buildCollectionExport({
    meta: {
      id: 'guanzipu',
      title: '官子谱',
      author: '过百龄',
      description: '',
      licenseScope: 'public_domain_classical',
    },
    items: [
      {
        parsed: item,
        title: '官子谱 第1题',
        objective: '黑先',
        levels: ['1d-3d'],
        stage: '中盘',
        topics: ['手筋'],
        kataResult,
        candidates: cands,
      },
    ],
    onlySolved: true,
  });

  const prob = exported.problems[0];
  // Lean published export omits redundant candidates/fileName/engine while keeping full moves tree!
  assert.equal(prob.candidates, undefined);
  assert.equal(prob.fileName, undefined);
  // Root move S17 should have TWO opponent defense children (S18 and R18)!
  const rootS17 = prob.moves.find((n) => n.x === 17 && n.y === 2);
  assert.ok(rootS17);
  assert.equal(rootS17.children.length, 2);
  const wrongO17 = prob.moves.find((n) => n.x === 13 && n.y === 2);
  assert.ok(wrongO17);
  assert.equal(wrongO17.outcome, 'wrong');
  assert.ok(wrongO17.children.length >= 1);
});

test('parseSgfCollectionText expands Tasuki book-tree SGF and multi-game SGF cleanly', () => {
  const tasukiBook = `(;FF[4]GM[1]SZ[19]
C[Lee Chang-ho's Selected Life and Death Go Problems

This is a collection of 2 sample problems.]
(;C[volume 1, problem 1]PL[B]AB[bb][ac][ab]AW[fd][ba][ed])
(;C[volume 1, problem 2]PL[W]AB[dc][cc]AW[dd][cd])
)`;
  const res1 = parseSgfCollectionText('lee-chang-ho.sgf', tasukiBook);
  assert.equal(
    res1.collectionTitle,
    "Lee Chang-ho's Selected Life and Death Go Problems"
  );
  assert.equal(res1.items.length, 2);
  assert.equal(res1.items[0].title, 'volume 1, problem 1');
  assert.equal(res1.items[0].stones.length, 6);
  assert.equal(res1.items[0].toPlay, 'B');
  assert.equal(res1.items[1].title, 'volume 1, problem 2');
  assert.equal(res1.items[1].toPlay, 'W');

  const multiGame = `(;FF[4]GM[1]SZ[9]PL[B]AB[cc]AW[dd])(;FF[4]GM[1]SZ[9]PL[W]AB[ee]AW[ff])`;
  const res2 = parseSgfCollectionText('multi.sgf', multiGame);
  assert.equal(res2.items.length, 2);
  assert.equal(res2.items[0].toPlay, 'B');
  assert.equal(res2.items[1].toPlay, 'W');
});

test('extractOriginalSgfBranches and compareOriginalWithKataGo detect matches and disagreements', () => {
  const sgfWithAnswers =
    '(;FF[4]GM[1]CA[UTF-8]SZ[19]PL[B]AB[qd][pe][qe]AW[pd][pc][qc](;B[rc];W[rb];B[qb]C[正解])(;B[oc];W[rc]C[失败]))';
  const item = parseUnansweredSgfItem('guanzipu_01.sgf', sgfWithAnswers);
  assert.equal(item.originalBranches?.length, 2);
  assert.equal(item.originalBranches?.[0].firstGtp, 'S17');
  assert.equal(item.originalBranches?.[0].hintOutcome, 'right');
  assert.equal(item.originalBranches?.[1].hintOutcome, 'wrong');

  const matchingCands = extractCandidatesFromKataGo(19, item.stones, 'B', [
    { gtp: 'S17', x: 17, y: 2, winrate: 94, scoreLead: 12, pv: ['S17', 'S18'] },
    { gtp: 'O17', x: 13, y: 2, winrate: 40, scoreLead: -5, pv: ['O17', 'S17'] },
  ]);
  assert.equal(
    compareOriginalWithKataGo(item.originalBranches, matchingCands).verdict,
    'match'
  );

  const differingCands = extractCandidatesFromKataGo(19, item.stones, 'B', [
    { gtp: 'O17', x: 13, y: 2, winrate: 95, scoreLead: 14, pv: ['O17', 'S17'] },
    { gtp: 'S17', x: 17, y: 2, winrate: 60, scoreLead: 2, pv: ['S17', 'O17'] },
  ]);
  const cmp = compareOriginalWithKataGo(item.originalBranches, differingCands);
  assert.equal(cmp.verdict, 'diff');
  assert.equal(cmp.originalInKataCandidate?.gtp, 'S17');
});

test('estimateKataGoDifficulty classifies easy 9x9 vs blind-spot deep 19x19 accurately', () => {
  const easy = estimateKataGoDifficulty({
    boardSize: 9,
    stoneCount: 6,
    candidates: [
      {
        id: 'a',
        gtp: 'A8',
        x: 0,
        y: 1,
        winrate: 99,
        scoreLead: 20,
        winrateDrop: 0,
        scoreDrop: 0,
        prior: 0.72,
        outcome: 'right',
        annotation: 'best',
        pv: ['A8'],
        moves: [{ x: 0, y: 1, color: 'B' }],
      },
    ],
  });
  assert.equal(easy.level, 'beginner');

  const hard = estimateKataGoDifficulty({
    boardSize: 19,
    stoneCount: 26,
    candidates: [
      {
        id: 'a',
        gtp: 'S17',
        x: 17,
        y: 2,
        winrate: 94,
        scoreLead: 15,
        winrateDrop: 0,
        scoreDrop: 0,
        prior: 0.04,
        outcome: 'right',
        annotation: 'best',
        pv: ['S17', 'S18', 'R18', 'Q19', 'T18', 'T17', 'S19', 'R19', 'T16'],
        moves: Array.from({ length: 9 }, (_, i) => ({
          x: 17,
          y: 2,
          color: i % 2 === 0 ? ('B' as const) : ('W' as const),
        })),
      },
      {
        id: 'b',
        gtp: 'R18',
        x: 16,
        y: 1,
        winrate: 25,
        scoreLead: -12,
        winrateDrop: 69,
        scoreDrop: 27,
        prior: 0.35,
        outcome: 'wrong',
        annotation: 'bad',
        pv: ['R18', 'S17'],
        moves: [
          { x: 16, y: 1, color: 'B' },
          { x: 17, y: 2, color: 'W' },
        ],
      },
    ],
  });
  assert.equal(hard.level, '4d+');
});

test('extractVolumeKey and suggestLevelsForVolumes map 6-volume Lee Chang-ho book cleanly', () => {
  assert.equal(extractVolumeKey('volume 1, problem 1'), 'volume 1');
  assert.equal(extractVolumeKey('Volume 6, problem 123'), 'volume 6');
  assert.equal(extractVolumeKey('第3卷 第12题'), '第3卷');
  assert.equal(extractVolumeKey('problem 7-46, white to play'), 'chapter 7');
  assert.equal(extractVolumeKey('Corner Atari'), null);

  const map = suggestLevelsForVolumes([
    'volume 6',
    'volume 1',
    'volume 4',
    'volume 2',
    'volume 5',
    'volume 3',
  ]);
  assert.equal(map['volume 1'], '15k-9k');
  assert.equal(map['volume 2'], '8k-4k');
  assert.equal(map['volume 3'], '8k-4k');
  assert.equal(map['volume 4'], '3k-1k');
  assert.equal(map['volume 5'], '1d-3d');
  assert.equal(map['volume 6'], '4d+');
});

test('buildSolvedCollectionSgf emits standard FF[4] SGF with RIGHT and WRONG leaf markers', () => {
  const sgf = '(;FF[4]GM[1]CA[UTF-8]SZ[19]PL[B]AB[qd][pe][qe]AW[pd][pc][qc])';
  const item = parseUnansweredSgfItem('001.sgf', sgf);
  const cands = extractCandidatesFromKataGo(19, item.stones, 'B', [
    { gtp: 'S17', x: 17, y: 2, winrate: 94, scoreLead: 12, pv: ['S17', 'S18'] },
    { gtp: 'O17', x: 13, y: 2, winrate: 40, scoreLead: -5, pv: ['O17', 'S17'] },
  ]);
  const res = buildSolvedCollectionSgf({
    meta: {
      id: 'test-book',
      title: 'Test Book',
      author: '',
      description: '',
      licenseScope: 'public_domain_classical',
    },
    items: [
      {
        parsed: item,
        title: 'Problem 1',
        objective: '黑先',
        levels: ['1d-3d'],
        stage: '中盘',
        topics: ['死活'],
        kataResult: null,
        candidates: cands,
      },
    ],
  });
  assert.equal(res.count, 1);
  assert.match(res.sgf, /FF\[4\]GM\[1\]/);
  assert.match(res.sgf, /RIGHT/);
  assert.match(res.sgf, /WRONG/);
});

test('buildFunWithTsumegoExport emits canonical Fun with Tsumego JSON array with exact rank/tree schema & round-trips', () => {
  const sgf = '(;FF[4]GM[1]CA[UTF-8]SZ[19]PL[B]AB[qd][pe][qe]AW[pd][pc][qc])';
  const item = parseUnansweredSgfItem('001.sgf', sgf);
  const cands = extractCandidatesFromKataGo(19, item.stones, 'B', [
    { gtp: 'S17', x: 17, y: 2, winrate: 94, scoreLead: 12, pv: ['S17', 'S18', 'R18'] },
    { gtp: 'O17', x: 13, y: 2, winrate: 40, scoreLead: -5, pv: ['O17', 'S17'] },
  ]);

  const { puzzles, skipped } = buildFunWithTsumegoExport({
    meta: {
      id: 'gokyo-shumyo',
      title: 'Gokyo Shumyo',
      author: 'Hayashi Genbi',
      description: '',
      licenseScope: 'public_domain_classical',
    },
    items: [
      {
        parsed: item,
        title: 'problem 1-1, black to play',
        objective: '黑先活',
        levels: ['8k-4k'],
        stage: '中盘',
        topics: ['死活'],
        kataResult: null,
        candidates: cands,
      },
    ],
  });

  assert.equal(skipped, 0);
  assert.equal(Array.isArray(puzzles), true);
  assert.equal(puzzles.length, 1);

  const p = puzzles[0];
  assert.equal(p.id, 'gokyo-shumyo-001');
  assert.equal(p.difficulty, 'intermediate');
  assert.equal(p.aiRank, '6k');
  assert.equal(p.playerToMove, 'B');
  assert.equal(p.source, 'Gokyo Shumyo (Hayashi Genbi)');
  assert.equal(p.blackStones.length, 3);
  assert.equal(p.whiteStones.length, 3);
  assert.ok(Array.isArray(p.blackStones[0]) && p.blackStones[0].length === 2);
  assert.equal(p.moves.length, 2);
  assert.equal(p.moves[0].outcome, 'right');
  assert.equal(p.moves[0].children[0].color, 'W');
  assert.equal(p.moves[0].children[0].children[0].outcome, 'right');
  assert.equal(p.moves[1].outcome, 'wrong');
  assert.equal(p.moves[1].children[0].outcome, 'wrong');
  // Intermediate node should omit duplicated comment to keep JSON tiny
  assert.equal(p.moves[0].children[0].comment, undefined);

  // Verify round-trip back into Academy resume parser (MUST reconstruct candidates so status stays 'solved'!)
  const resumed = parseCollectionExportJson(JSON.stringify(puzzles));
  assert.equal(resumed.problems.length, 1);
  assert.equal(resumed.problems[0].toPlay, 'B');
  assert.equal(resumed.problems[0].levels[0], '8k-4k');
  assert.equal(resumed.problems[0].stones.length, 6);
  assert.equal(resumed.problems[0].status, 'solved');
  assert.equal(resumed.problems[0].candidates?.length, 2);
  assert.equal(resumed.problems[0].candidates?.[0].outcome, 'right');
  assert.equal(resumed.problems[0].candidates?.[1].outcome, 'wrong');

  // Also test rank mapping coverage
  assert.deepEqual(mapPuzzleLevelToTsumegoRank('beginner'), {
    difficulty: 'easy',
    aiRank: '15k',
  });
  assert.deepEqual(mapPuzzleLevelToTsumegoRank('4d+'), {
    difficulty: 'hard',
    aiRank: '4d',
  });
  assert.equal(typeof convertCollectionExportToFunWithTsumego, 'function');
});

test('extractCandidatesFromKataGo ranks by scoreLead when winrate is saturated (0.2% noise cannot beat +13pt move)', () => {
  const stones = [
    { x: 1, y: 1, color: 'W' as const },
    { x: 1, y: 2, color: 'B' as const },
    { x: 2, y: 2, color: 'B' as const },
    { x: 3, y: 2, color: 'B' as const },
    { x: 4, y: 2, color: 'B' as const },
    { x: 4, y: 1, color: 'B' as const },
  ];
  const cands = extractCandidatesFromKataGo(19, stones, 'B', [
    { gtp: 'C16', x: 2, y: 3, winrate: 0.2, scoreLead: -62.1, pv: ['C16', 'A18'] },
    { gtp: 'A18', x: 0, y: 1, winrate: 0.0, scoreLead: -48.7, pv: ['A18', 'C18'] },
    { gtp: 'A17', x: 0, y: 2, winrate: 0.0, scoreLead: -49.6, pv: ['A17', 'E19'] },
    { gtp: 'B19', x: 1, y: 0, winrate: 0.0, scoreLead: -58.2, pv: ['B19', 'A17'] },
    { gtp: 'C18', x: 2, y: 1, winrate: 0.0, scoreLead: -72.6, pv: ['C18', 'A17'] },
  ]);
  assert.equal(cands[0].gtp, 'A18');
  assert.equal(cands[0].outcome, 'right');
  assert.equal(cands[1].gtp, 'A17');
  assert.equal(cands[1].outcome, 'right');
  // B19 (-9.5), C16 (-13.4), C18 (-23.9) MUST all be wrong!
  assert.equal(cands[2].gtp, 'B19');
  assert.equal(cands[2].outcome, 'wrong');
  assert.equal(cands[3].gtp, 'C16');
  assert.equal(cands[3].outcome, 'wrong');
  assert.equal(cands[4].gtp, 'C18');
  assert.equal(cands[4].outcome, 'wrong');
});

test('parseUnansweredSgfItem extracts original Guanzipu branches even with wrapper comment nodes or child setup node', () => {
  // Pattern 1: MultiGo Chinese classical SGF with header root -> setup child -> comment/N wrapper nodes before moves
  const guanzipuMultiGo =
    '(;GM[1]FF[4]SZ[19]GN[官子谱第1题];AB[qd][pe][qe]AW[pd][pc][qc](;N[正解图]C[正解];B[rc];W[rb];B[qb])(;N[失败图]C[失败];B[oc];W[rc]))';
  const item = parseUnansweredSgfItem('guanzipu_001.sgf', guanzipuMultiGo);
  assert.equal(item.stones.length, 6);
  assert.equal(item.toPlay, 'B');
  assert.equal(item.originalBranches?.length, 2);
  assert.equal(item.originalBranches?.[0].firstGtp, 'S17');
  assert.equal(item.originalBranches?.[0].hintOutcome, 'right');
  assert.equal(item.originalBranches?.[1].firstGtp, 'P17');
  assert.equal(item.originalBranches?.[1].hintOutcome, 'wrong');

  // Pattern 2: Real Guanzipu 1.sgf with stale `PL[B]` header but White plays first (`;W[rh]`) + 上卷 volume detection
  const realGuanzipu =
    '(;AW[rb][qf][qh][qi][qj][pj][pl][ql][rl]AB[qc][pd][qe][rd][pf][of][oh][ph][oi][nj][nk][nl][om][pm][qm][rm][qk][rg]PL[B]GN[官子谱上卷第1题];W[rh];B[rk];W[sk];B[sh];W[rf]C[妙甚])';
  const g1 = parseUnansweredSgfItem('1.sgf', realGuanzipu);
  assert.equal(g1.title, '官子谱上卷第1题');
  assert.equal(g1.toPlay, 'W');
  assert.equal(g1.originalBranches?.length, 1);
  assert.equal(g1.originalBranches?.[0].firstGtp, 'S12');
  assert.equal(g1.originalBranches?.[0].moves.length, 5);
  assert.equal(g1.originalBranches?.[0].comment, '妙甚');
  assert.equal(extractVolumeKey(g1.title), '上卷');
});

test('classifyPoolSection and normalizeDraftPuzzle preserve independent classical book packs', () => {
  assert.equal(
    classifyPoolSection({ id: 'pro-001', sourceCategory: 'pro', moveNumber: 42 }),
    'real_game'
  );
  assert.equal(
    classifyPoolSection({ id: 'author-001', sourceCategory: 'teacher' }),
    'original'
  );
  assert.equal(
    classifyPoolSection({
      id: 'sgfsolve-guanzipu-1',
      collectionId: 'guanzipu',
      poolSection: 'classical',
    }),
    'classical'
  );

  const normalized = normalizeDraftPuzzle({
    id: 'sgfsolve-guanzipu-1',
    title: '官子谱上卷第1题',
    boardSize: 19,
    toPlay: 'W',
    objective: '白先',
    stones: [{ x: 17, y: 1, color: 'W' }],
    poolSection: 'classical',
    collectionId: 'guanzipu',
    collectionTitle: '官子谱',
    collectionAuthor: '过百龄·清',
    collectionIndex: 1,
  });
  assert.equal(normalized.poolSection, 'classical');
  assert.equal(normalized.collectionId, 'guanzipu');
  assert.equal(normalized.collectionTitle, '官子谱');
  assert.equal(normalized.collectionAuthor, '过百龄·清');
  assert.equal(normalized.collectionIndex, 1);
});

test('extractCandidatesFromKataGo ranks higher-score endgame moves (A7 +4.0, B3 +3.1) above lower-score high-WR move (A4 +2.6)', () => {
  const stones = [
    { x: 0, y: 13, color: 'W' as const },
    { x: 1, y: 12, color: 'W' as const },
    { x: 2, y: 12, color: 'W' as const },
    { x: 1, y: 13, color: 'B' as const },
  ];
  const cands = extractCandidatesFromKataGo(19, stones, 'W', [
    { gtp: 'A4', x: 0, y: 15, winrate: 96.6, scoreLead: 2.6, pv: ['A4'] },
    { gtp: 'A7', x: 0, y: 12, winrate: 94.4, scoreLead: 4.0, pv: ['A7'] },
    { gtp: 'B3', x: 1, y: 16, winrate: 92.5, scoreLead: 3.1, pv: ['B3'] },
    { gtp: 'E1', x: 4, y: 18, winrate: 79.5, scoreLead: 2.7, pv: ['E1'] },
    { gtp: 'B2', x: 1, y: 17, winrate: 22.2, scoreLead: -2.2, pv: ['B2'] },
  ]);
  assert.equal(cands[0].gtp, 'A7');
  assert.equal(cands[0].outcome, 'right');
  assert.equal(cands[1].gtp, 'B3');
  assert.equal(cands[1].outcome, 'right');
  assert.equal(cands[2].gtp, 'E1');
  assert.equal(cands[2].outcome, 'wrong');
  assert.equal(cands[3].gtp, 'A4');
  assert.equal(cands[3].outcome, 'wrong');
  assert.equal(cands[4].gtp, 'B2');
  assert.equal(cands[4].outcome, 'wrong');
});

test('original branch outcome parser avoids false-positive 活/杀 tags and handles 正解 with 错误 explanation', () => {
  const sgf =
    '(;GM[1]FF[4]SZ[19]AB[qd][pe][qe]AW[pd][pc][qc]' +
    '(;B[rc]C[正解：白若错误则黑活];W[rb])' +
    '(;B[oc]C[白净活，黑棋被杀];W[rc]))';
  const item = parseUnansweredSgfItem('tricky_comments.sgf', sgf);
  assert.equal(item.originalBranches?.length, 2);
  assert.equal(item.originalBranches?.[0].hintOutcome, 'right');
  // Bare 活/杀 without 正解 must NOT be tagged as 'right'!
  assert.equal(item.originalBranches?.[1].hintOutcome, 'unknown');
});

test('buildDraftFromSolvedCandidates uses deterministic book IDs and preserves customFocusBox', () => {
  const item = parseUnansweredSgfItem(
    'guanzipu_001.sgf',
    '(;FF[4]GM[1]SZ[19]PL[W]AB[qd][pe]AW[pd][pc])'
  );
  const cands = extractCandidatesFromKataGo(19, item.stones, 'W', [
    { gtp: 'S17', x: 17, y: 2, winrate: 60.0, scoreLead: 2.0, pv: ['S17'] },
  ]);
  const customBox = { minX: 12, maxX: 18, minY: 0, maxY: 6 };
  const draft = buildDraftFromSolvedCandidates({
    item,
    candidates: cands,
    levels: ['1d-3d'],
    stage: '收官',
    topics: ['官子'],
    customFocusBox: customBox,
    collection: { id: 'guanzipu', title: '官子谱', author: '过百龄', index: 7 },
  });
  assert.equal(draft.id, 'book-guanzipu-0007');
  assert.deepEqual(draft.focusBox, customBox);
});

test('parseSolvedJsonForPoolImport converts both Fun with Tsumego JSON array and Academy progress JSON into classical book packs', () => {
  const item = parseUnansweredSgfItem(
    'guanzipu_001.sgf',
    '(;FF[4]GM[1]SZ[19]PL[B]AB[qd][pe][qe]AW[pd][pc][qc])'
  );
  const cands = extractCandidatesFromKataGo(19, item.stones, 'B', [
    { gtp: 'S17', x: 17, y: 2, winrate: 95.0, scoreLead: 8.0, pv: ['S17', 'S18', 'R18'] },
    { gtp: 'P17', x: 14, y: 2, winrate: 12.0, scoreLead: -10.0, pv: ['P17', 'S17'] },
  ]);
  const meta = {
    id: 'guanzipu',
    title: '官子谱',
    author: '过百龄',
    description: '',
    licenseScope: 'public_domain_classical' as const,
  };

  // 1) Native Fun with Tsumego canonical JSON array (`*_tsumego.json`)
  const { puzzles } = buildFunWithTsumegoExport({
    meta,
    items: [
      {
        parsed: item,
        title: '官子谱上卷第1题',
        objective: '黑先',
        levels: ['1d-3d'],
        stage: '收官',
        topics: ['官子'],
        kataResult: null,
        candidates: cands,
      },
    ],
  });
  const fromTsumego = parseSolvedJsonForPoolImport(
    JSON.stringify(puzzles),
    'guanzipu_tsumego.json',
    'zh'
  );
  assert.ok(fromTsumego);
  assert.equal(fromTsumego.drafts.length, 1);
  assert.equal(fromTsumego.drafts[0].poolSection, 'classical');
  assert.equal(fromTsumego.drafts[0].stones.length, 6);
  assert.equal(fromTsumego.drafts[0].rightMoves.length, 1);
  assert.equal(fromTsumego.drafts[0].wrongMoves.length, 1);
  assert.equal(fromTsumego.drafts[0].moves?.length, 2);

  // 2) Academy progress JSON (`fun-with-tsumego-collection`)
  const progressObj = buildCollectionExport({
    meta,
    items: [
      {
        parsed: item,
        title: '官子谱上卷第1题',
        objective: '黑先',
        levels: ['1d-3d'],
        stage: '收官',
        topics: ['官子'],
        kataResult: null,
        candidates: cands,
      },
    ],
    onlySolved: false,
  });
  const fromProgress = parseSolvedJsonForPoolImport(
    JSON.stringify(progressObj),
    'guanzipu_progress.json',
    'zh'
  );
  assert.ok(fromProgress);
  assert.equal(fromProgress.collectionTitle, '官子谱');
  assert.equal(fromProgress.drafts.length, 1);
  assert.equal(fromProgress.drafts[0].id, 'book-guanzipu-0001');

  // 3) Legacy `{ puzzles: [...] }` returns null so caller uses legacy review modal
  assert.equal(
    parseSolvedJsonForPoolImport(JSON.stringify({ puzzles: [] }), 'legacy_solved.json'),
    null
  );

  // 4) Classical Chinese 3-volume books (官子谱 上/中/下卷) never map 上卷 to beginner!
  const gzLevels = suggestLevelsForVolumes(['上卷', '中卷', '下卷'], '官子谱');
  assert.equal(gzLevels['上卷'], '1d-3d');
  assert.equal(gzLevels['中卷'], '1d-3d');
  assert.equal(gzLevels['下卷'], '4d+');
});

test('extractCandidatesFromKataGo blocks low-visit MCTS hallucinations (T11 +8.7 @ 3v) from beating verified moves (T17/S13/T10)', () => {
  const stones = [
    { x: 16, y: 2, color: 'W' as const },
    { x: 17, y: 2, color: 'W' as const },
    { x: 16, y: 3, color: 'B' as const },
    { x: 17, y: 3, color: 'B' as const },
  ];
  const cands = extractCandidatesFromKataGo(19, stones, 'W', [
    { gtp: 'T11', x: 18, y: 8, winrate: 87.3, scoreLead: 8.7, visits: 3, pv: ['T11'] },
    { gtp: 'T17', x: 18, y: 2, winrate: 95.7, scoreLead: 2.8, visits: 320, pv: ['T17'] },
    { gtp: 'S13', x: 17, y: 6, winrate: 96.4, scoreLead: 2.7, visits: 280, pv: ['S13'] },
    { gtp: 'T10', x: 18, y: 9, winrate: 97.6, scoreLead: 2.2, visits: 380, pv: ['T10'] },
  ]);
  assert.equal(cands[0].gtp, 'T17');
  assert.equal(cands[0].outcome, 'right');
  assert.equal(cands[1].gtp, 'S13');
  assert.equal(cands[1].outcome, 'right');
  assert.equal(cands[2].gtp, 'T10');
  assert.equal(cands[2].outcome, 'right');
  // Unverified 3-visit hallucination T11 MUST be pushed behind all verified moves and marked wrong!
  assert.equal(cands[3].gtp, 'T11');
  assert.equal(cands[3].outcome, 'wrong');
});

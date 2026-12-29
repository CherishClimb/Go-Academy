import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectUnfinishedGame,
  estimateUnfinishedBoard,
  judgePositionFromEstimate,
  pointKey,
  scoreGoPosition,
} from '../src/lib/goScoring.ts';
import type { StoneColor } from '../src/lib/goEngine.ts';

function boardFromStrings(rows: string[]): (StoneColor | null)[][] {
  return rows.map((row) =>
    row.split('').map((ch) => (ch === 'B' ? 'B' : ch === 'W' ? 'W' : null))
  );
}

test('exact Chinese and Japanese scoring agree cleanly on a finished 9x9 board', () => {
  // Clean 9x9 split: columns 0..3 Black, col 4 Black wall, col 5 White wall, cols 6..8 White
  const board = boardFromStrings([
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
  ]);
  // Black: 9 stones + 36 empty = 45 area; White: 9 stones + 27 empty = 36 area
  const cn = scoreGoPosition({
    board,
    toPlay: 'B',
    ruleset: 'chinese',
    komi: 7.5,
    deadStones: [],
    capturedByBlack: 0,
    capturedByWhite: 0,
    useEstimate: false,
  });
  assert.equal(cn.blackStones, 9);
  assert.equal(cn.blackTerritory, 36);
  assert.equal(cn.blackTotal, 45);
  assert.equal(cn.whiteTotal, 43.5);
  assert.equal(cn.winner, 'B');
  assert.equal(cn.resultText, 'B+1.5');

  // Japanese territory scoring with 6.5 komi and 2 White captures
  const jp = scoreGoPosition({
    board,
    toPlay: 'B',
    ruleset: 'japanese',
    komi: 6.5,
    deadStones: [],
    capturedByBlack: 0,
    capturedByWhite: 2,
    useEstimate: false,
  });
  // Black: 36 territory + 0 caps = 36; White: 27 territory + 2 caps + 6.5 = 35.5
  assert.equal(jp.blackTotal, 36);
  assert.equal(jp.whiteTotal, 35.5);
  assert.equal(jp.winner, 'B');
  assert.equal(jp.resultText, 'B+0.5');
});

test('dead stone marking adds to opponent territory and Japanese captures', () => {
  const board = boardFromStrings([
    '.W..BW...',
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
  ]);
  const jp = scoreGoPosition({
    board,
    toPlay: 'B',
    ruleset: 'japanese',
    komi: 6.5,
    deadStones: [pointKey(1, 0)],
    capturedByBlack: 0,
    capturedByWhite: 0,
    useEstimate: false,
  });
  // Dead white stone at (1,0) becomes 1 Black territory point + 1 Black prisoner!
  assert.equal(jp.blackTerritory, 36);
  assert.equal(jp.blackCaptures, 1);
  assert.equal(jp.blackTotal, 37);
  assert.equal(jp.whiteTotal, 33.5);
  assert.equal(jp.resultText, 'B+3.5');
});

test('Monte Carlo estimator detects trapped dead stone and scores unfinished 9x9 border accurately', () => {
  // Unfinished 9x9 board: Black wall has a 1-point gap at (4,4) AND a trapped dead White stone at (1,1) surrounded by Black
  const board = boardFromStrings([
    '.B..BW...',
    'BW.BBW...',
    '.B..BW...',
    '....BW...',
    '.....W...',
    '....BW...',
    '....BW...',
    '....BW...',
    '....BW...',
  ]);

  const est = estimateUnfinishedBoard(board, 'B', { iterations: 160, seed: 42 });
  // Trapped dead White stone at (1,1) inside Black's corner should be flagged dead!
  assert.ok(
    est.suggestedDeadStones.includes(pointKey(1, 1)),
    `Expected (1,1) to be flagged dead, got: ${JSON.stringify(est.suggestedDeadStones)}`
  );

  // Scoring with Smart Estimate ON should assign Black a clear win even with the unfinished gap at (4,4)!
  const res = scoreGoPosition({
    board,
    toPlay: 'B',
    ruleset: 'chinese',
    komi: 5.5,
    deadStones: est.suggestedDeadStones,
    capturedByBlack: 0,
    capturedByWhite: 0,
    useEstimate: true,
    precomputedEstimate: est,
  });
  assert.equal(res.usedEstimate, true);
  assert.equal(res.winner, 'B');
  assert.ok(res.blackTerritory >= 25, `Expected large Black territory, got ${res.blackTerritory}`);
  assert.ok(res.whiteTerritory >= 20, `Expected clear White territory, got ${res.whiteTerritory}`);
});

test('Smart Estimate keeps 1-point dame strictly neutral (0 pts) on finished boards', () => {
  // 9x9 finished split with 1-point dame at (4,4) touching both B and W
  const board = boardFromStrings([
    '...B.W...',
    '...BBW...',
    '...BWW...',
    '...BBW...',
    '...B.W...',
    '...BBW...',
    '...BWW...',
    '...BBW...',
    '...B.W...',
  ]);
  const res = scoreGoPosition({
    board,
    toPlay: 'B',
    ruleset: 'chinese',
    komi: 7.5,
    deadStones: [],
    capturedByBlack: 0,
    capturedByWhite: 0,
    useEstimate: true,
  });
  // Three isolated 1-point dame cells at (4,0), (4,4), (4,8) must remain strictly dame!
  assert.equal(res.usedEstimate, false);
  assert.equal(res.openBorderCount, 0);
  assert.equal(res.dameCount, 3);
  assert.equal(res.blackTerritory, 27);
  assert.equal(res.whiteTerritory, 27);
});

test('detectUnfinishedGame distinguishes open mid-game boards from finished boards', () => {
  const openBoard = boardFromStrings([
    '.........',
    '..B...W..',
    '.........',
    '.........',
    '.........',
    '.........',
    '..W...B..',
    '.........',
    '.........',
  ]);
  const openCheck = detectUnfinishedGame({
    boardSize: 9,
    board: openBoard,
    toPlay: 'B',
    ruleset: 'chinese',
    komi: 7.5,
    moveCount: 4,
    capturedByBlack: 0,
    capturedByWhite: 0,
  });
  assert.equal(openCheck.isUnfinished, true);
  assert.ok(openCheck.openBorderCount >= 50);

  const finishedBoard = boardFromStrings([
    '...B.W...',
    '...BBW...',
    '...BWW...',
    '...BBW...',
    '...B.W...',
    '...BBW...',
    '...BWW...',
    '...BBW...',
    '...B.W...',
  ]);
  const doneCheck = detectUnfinishedGame({
    boardSize: 9,
    board: finishedBoard,
    toPlay: 'B',
    ruleset: 'chinese',
    komi: 7.5,
    moveCount: 30,
    capturedByBlack: 0,
    capturedByWhite: 0,
  });
  assert.equal(doneCheck.isUnfinished, false);
  assert.equal(doneCheck.openBorderCount, 0);
});

test('judgePositionFromEstimate accurately scores an unfinished board using continuous ownership', () => {
  const openBoard = boardFromStrings([
    '.........',
    '..B...W..',
    '.........',
    '.........',
    '.........',
    '.........',
    '..B...W..',
    '.........',
    '.........',
  ]);
  const ownership = Array.from({ length: 9 }, () =>
    Array.from({ length: 9 }, (_, x) => (x < 5 ? 1.0 : -1.0))
  );
  const verdict = judgePositionFromEstimate({
    board: openBoard,
    toPlay: 'B',
    ruleset: 'chinese',
    komi: 7.5,
    capturedByBlack: 0,
    capturedByWhite: 0,
    estimate: { ownership, suggestedDeadStones: [], iterations: 28 },
  });
  assert.equal(verdict.winner, 'B');
  assert.equal(verdict.margin, 1.5);
  assert.equal(verdict.resultText, 'B+1.5');
});

test('judgePositionFromEstimate prefers cloud rule-aware scoreLead and snaps to komi parity', () => {
  const board = boardFromStrings([
    '...B.W...',
    '...BBW...',
    '...BWW...',
    '...BBW...',
    '...B.W...',
    '...BBW...',
    '...BWW...',
    '...BBW...',
    '...B.W...',
  ]);
  const ownership = Array.from({ length: 9 }, () => Array.from({ length: 9 }, () => 0));

  // Half-point komi: -1.1 snaps cleanly to W+1.5 (e.g. Japanese seki / unplayed ko)
  const wLead = judgePositionFromEstimate({
    board,
    toPlay: 'B',
    ruleset: 'japanese',
    komi: 6.5,
    capturedByBlack: 0,
    capturedByWhite: 0,
    estimate: { ownership, suggestedDeadStones: [], iterations: 40, scoreLead: -1.1, blackWinrate: 0.12 },
  });
  assert.equal(wLead.winner, 'W');
  assert.equal(wLead.margin, 1.5);
  assert.equal(wLead.resultText, 'W+1.5');

  // Half-point komi: +0.1 snaps cleanly to B+0.5 (never Draw)
  const bTiny = judgePositionFromEstimate({
    board,
    toPlay: 'B',
    ruleset: 'japanese',
    komi: 6.5,
    capturedByBlack: 0,
    capturedByWhite: 0,
    estimate: { ownership, suggestedDeadStones: [], iterations: 40, scoreLead: 0.1, blackWinrate: 0.55 },
  });
  assert.equal(bTiny.winner, 'B');
  assert.equal(bTiny.margin, 0.5);
  assert.equal(bTiny.resultText, 'B+0.5');

  // Integer komi: 0.2 snaps to Draw
  const intDraw = judgePositionFromEstimate({
    board,
    toPlay: 'B',
    ruleset: 'chinese',
    komi: 0,
    capturedByBlack: 0,
    capturedByWhite: 0,
    estimate: { ownership, suggestedDeadStones: [], iterations: 40, scoreLead: 0.2, blackWinrate: 0.51 },
  });
  assert.equal(intDraw.winner, 'Draw');
  assert.equal(intDraw.margin, 0);
  assert.equal(intDraw.resultText, 'Draw');

  // Regression guard (Codex P0-03): absent scoreLead must NOT be fabricated as 0 -> B+0.5!
  const allBlackBoard = boardFromStrings([
    '.........',
    '....B....',
    '.........',
    '.........',
    '.........',
    '.........',
    '.........',
    '.........',
    '.........',
  ]);
  const allBlackOwn = Array.from({ length: 9 }, () => Array.from({ length: 9 }, () => 1.0));
  const noScalar = judgePositionFromEstimate({
    board: allBlackBoard,
    toPlay: 'W',
    ruleset: 'chinese',
    komi: 7.5,
    capturedByBlack: 0,
    capturedByWhite: 0,
    estimate: { ownership: allBlackOwn, suggestedDeadStones: [], iterations: 24 },
  });
  assert.equal(noScalar.winner, 'B');
  assert.equal(noScalar.margin, 73.5);
  assert.equal(noScalar.resultText, 'B+73.5');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { importCandidatePack, replayVariation } from '../src/lib/candidateImport.ts';
import { exportDraftPack, parsePuzzlePack } from '../src/lib/packExport.ts';
import { normalizePuzzleTags } from '../src/lib/puzzleTags.ts';

const candidate = (extra: Record<string, unknown> = {}) => ({
  sourceGame: 'games/example.sgf', moveNumber: 40, boardSize: 19,
  stones: [{ x: 3, y: 3, color: 'B' }], winrateDrop: 10, topGap: 10, scoreLoss: 3,
  rightMoves: [{ x: 4, y: 4 }], wrongMoves: [{ x: 5, y: 5 }], ...extra,
});

test('stage boundaries use one-based target move numbers', () => {
  const values = [1, 40, 41, 150, 151, 500];
  const pack = importCandidatePack(values.map(moveNumber => candidate({ moveNumber })));
  assert.deepEqual(pack.puzzles.map(p => p.stage), ['布局', '布局', '中盘', '中盘', '收官', '收官']);
});

test('all AI thresholds are inclusive, independent, and apply in every stage', () => {
  const highlights = (extra: Record<string, unknown>) => importCandidatePack([candidate(extra)]).puzzles[0].aiHighlight;
  assert.deepEqual(highlights({}), ['妙手', '恶手', '官子亏目']);
  assert.deepEqual(highlights({ topGap: 9.99, winrateDrop: 9.99, scoreLoss: 2.99 }), []);
  assert.deepEqual(highlights({ topGap: 10, winrateDrop: 0, scoreLoss: 0 }), ['妙手']);
  assert.deepEqual(highlights({ topGap: 0, winrateDrop: 10, scoreLoss: 0 }), ['恶手']);
  assert.deepEqual(highlights({ topGap: 0, winrateDrop: 0, scoreLoss: 3, moveNumber: 1 }), ['官子亏目']);
});

test('preserves provenance, deterministic IDs, and review status without mutating input', () => {
  const input = [candidate()];
  const before = structuredClone(input);
  const first = importCandidatePack(input);
  const puzzle = first.puzzles[0];
  assert.deepEqual(input, before);
  assert.deepEqual(first, importCandidatePack(input));
  assert.equal(first.schemaVersion, 1);
  assert.equal(first.licenseScope, 'proprietary');
  assert.equal(first.commercialUse, true);
  assert.equal(puzzle.sourceGame, input[0].sourceGame);
  assert.equal(puzzle.moveNumber, 40);
  assert.equal(puzzle.scoreLoss, 3);
  assert.equal(puzzle.status, 'draft');
  assert.deepEqual(puzzle.topic, []);
  assert.equal(puzzle.toPlay, 'W');
  assert.equal(importCandidatePack([candidate({ moveNumber: 41 })]).puzzles[0].toPlay, 'B');
});

test('explicit colors override fallback and fallback overrides move parity', () => {
  assert.equal(importCandidatePack([candidate()], { defaultToPlay: 'B' }).puzzles[0].toPlay, 'B');
  assert.equal(importCandidatePack([candidate({ toPlay: 'W' })], { defaultToPlay: 'B' }).puzzles[0].toPlay, 'W');
  assert.throws(() => importCandidatePack([candidate({ toPlay: null })]), /toPlay/);
});

test('normalizes GTP, zero-based point objects, pairs, and pass', () => {
  const pack = importCandidatePack({ candidates: [candidate({ boardSize: 9, stones: [],
    rightMoves: ['A1', 'J9', 'pass'], wrongMoves: [[3, 4], { x: 4, y: 5 }] })] });
  assert.deepEqual(pack.puzzles[0].rightMoves, [{ x: 0, y: 8 }, { x: 8, y: 0 }, { type: 'pass' }]);
  assert.deepEqual(pack.puzzles[0].wrongMoves, [{ x: 3, y: 4 }, { x: 4, y: 5 }]);
  assert.deepEqual(importCandidatePack([candidate({ stones: [], rightMoves: ['T19'], wrongMoves: [] })]).puzzles[0].rightMoves,
    [{ x: 18, y: 0 }]);
});

test('keeps manual labels and merges inferred highlights without duplicates', () => {
  const puzzle = importCandidatePack([candidate({ stage: '中盘', topic: ['厚薄/攻防', '手筋', '手筋'],
    aiHighlight: ['恶手', '恶手'] })]).puzzles[0];
  assert.equal(puzzle.stage, '中盘');
  assert.deepEqual(puzzle.topic, ['厚薄/攻防', '手筋']);
  assert.deepEqual(puzzle.aiHighlight, ['恶手', '妙手', '官子亏目']);
  assert.throws(() => normalizePuzzleTags({ stage: 'endgame' }), /stage/);
  assert.deepEqual(normalizePuzzleTags({ topic: [' 攻击 ', '攻击'] }).topic, ['攻击']);
  assert.throws(() => normalizePuzzleTags({ topic: [' '] }), /topic/);
  assert.throws(() => normalizePuzzleTags({ topic: [123] }), /topic/);
  assert.throws(() => normalizePuzzleTags({ aiHighlight: ['AI推荐'] }), /aiHighlight/);
  assert.throws(() => normalizePuzzleTags({ topic: '手筋' }), /array/);
});

test('exports and parses untagged legacy drafts while retaining their original fields', () => {
  const old = { id: 'legacy', title: '旧题', boardSize: 9, toPlay: 'B' as const,
    objective: '做活', stones: [{ x: 0, y: 0, color: 'B' as const }] };
  const raw = JSON.stringify({ schemaVersion: 1, licenseScope: 'proprietary', commercialUse: true, puzzles: [old] });
  const parsed = parsePuzzlePack('\uFEFF' + raw).puzzles[0];
  for (const [key, value] of Object.entries(old)) assert.deepEqual(parsed[key as keyof typeof parsed], value);
  assert.equal(Object.hasOwn(parsed, 'stage'), false);
  assert.deepEqual(parsed.topic, []);
  assert.deepEqual(parsed.aiHighlight, []);
  assert.deepEqual(JSON.parse(exportDraftPack([old])).puzzles[0], parsed);
});

test('candidate export/parse retains answers, tags, metrics and source fields', () => {
  const imported = importCandidatePack([candidate()]);
  assert.deepEqual(parsePuzzlePack(exportDraftPack(imported.puzzles)), imported);
  assert.throws(() => parsePuzzlePack(JSON.stringify({ ...imported, licenseScope: 'non-commercial' })), /licenseScope/);
});

test('rejects invalid required fields and points with the failing entry path', () => {
  for (const field of ['sourceGame', 'moveNumber', 'boardSize', 'stones', 'winrateDrop', 'topGap', 'scoreLoss', 'rightMoves', 'wrongMoves']) {
    const raw = candidate();
    delete raw[field as keyof typeof raw];
    assert.throws(() => importCandidatePack([raw]), new RegExp(`candidates\\[0\\].${field}`));
  }
  for (const extra of [
    { moveNumber: 0 }, { moveNumber: 1.5 }, { boardSize: 20 }, { topGap: NaN },
    { scoreLoss: Infinity }, { winrateDrop: '10' }, { rightMoves: [] },
    { stones: [{ x: 19, y: 0, color: 'B' }] },
    { stones: [{ x: 0, y: 0, color: 'B' }, { x: 0, y: 0, color: 'W' }] },
    { rightMoves: ['I4'] }, { rightMoves: ['T20'] }, { rightMoves: [[-1, 0]] },
    { rightMoves: [[1.5, 0]] }, { rightMoves: [[1, 2, 3]] },
    { rightMoves: [{ x: 3, y: 3 }] }, { rightMoves: [{ x: 4, y: 4 }, [4, 4]] },
    { wrongMoves: [{ x: 4, y: 4 }] },
  ]) assert.throws(() => importCandidatePack([candidate(extra)]), /candidates\[0\]/);
  assert.throws(() => importCandidatePack([candidate(), candidate()]), /duplicate ID/);
  assert.throws(() => importCandidatePack([]), /non-empty array/);
});

test('CLI validates before writing, preserves existing output and leaves source unchanged', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fwga-candidates-'));
  const cli = fileURLToPath(new URL('../scripts/import-candidates.mjs', import.meta.url));
  const input = join(directory, 'input.json');
  const output = join(directory, 'pack.json');
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  try {
    const source = '\uFEFF' + JSON.stringify([candidate()]);
    await writeFile(input, source);
    const imported = run(input, output, '--to-play', 'B');
    assert.equal(imported.status, 0, imported.stderr);
    assert.match(imported.stdout, /Imported 1 draft/);
    const written = await readFile(output, 'utf8');
    assert.equal(parsePuzzlePack(written).puzzles[0].toPlay, 'B');
    assert.equal(await readFile(input, 'utf8'), source);
    assert.notEqual(run(input, output).status, 0);
    assert.equal(await readFile(output, 'utf8'), written);
    assert.equal(run(input, output, '--force').status, 0);
    assert.notEqual(run(input, input, '--force').status, 0);
    const validated = await readFile(output, 'utf8');
    await writeFile(input, JSON.stringify([candidate({ rightMoves: [] })]));
    assert.notEqual(run(input, output, '--force').status, 0);
    assert.equal(await readFile(output, 'utf8'), validated);
    assert.equal(run('--help').status, 0);
    assert.notEqual(run(input, output, '--to-play', 'X').status, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('imports Colab candidates.json format with GTP stones, scoreDrop, 0..1 winrates, PV and explanation', () => {
  const colabEntry = {
    id: 'game1_m070',
    sourceGame: '0410A_jiKeshi4-FASoko-2.sgf',
    moveNumber: 70,
    toPlay: 'W',
    boardSize: 19,
    stones: [['B', 'D4'], ['W', 'Q16']],
    stage: '中盘',
    aiHighlight: ['恶手'],
    topic: [],
    winrateDrop: 0.338,
    topGap: 0.0139,
    scoreLead: 6.35,
    scoreDrop: 5.32,
    aiSummary: '中盘恶手：推荐 E10（胜率 78.1%，目数 +6.4 目）；实战 H8 亏 33.8% 胜率（约亏 5.3 目）。',
    explanation: '',
    rightMoves: [
      { gtp: 'E10', winrate: 0.781, scoreLead: 6.4, pv: ['E10', 'F10', 'E9'] },
      { gtp: 'J10', winrate: 0.772, scoreLead: 6.0, pv: ['J10', 'H10'] },
    ],
    wrongMoves: [
      { gtp: 'H8', winrate: 0.443, scoreLead: 1.03, scoreDrop: 5.32, pv: ['H8', 'E10', 'D10'], note: '实战恶手' },
    ],
  };

  const pack = importCandidatePack([colabEntry]);
  const p = pack.puzzles[0];
  assert.equal(p.winrateDrop, 33.8);
  assert.equal(p.topGap, 1.39);
  assert.equal(p.scoreLoss, 5.32);
  assert.equal(p.scoreLead, 6.35);
  assert.deepEqual(p.aiHighlight, ['恶手']); // Must NOT falsely add 官子亏目 on 中盘!
  assert.equal(p.aiSummary, colabEntry.aiSummary);
  assert.equal(p.explanation, '');
  assert.deepEqual(p.stones, [{ x: 3, y: 15, color: 'B' }, { x: 15, y: 3, color: 'W' }]);
  assert.equal(p.rightMoves.length, 2);
  assert.equal(p.rightMoves[0].gtp, 'E10');
  assert.equal(p.rightMoves[0].winrate, 78.1);
  assert.deepEqual(p.rightMoves[0].pv, ['E10', 'F10', 'E9']);
  assert.equal(p.wrongMoves[0].note, '实战恶手');
  assert.equal(p.wrongMoves[0].scoreDrop, 5.32);

  // Round-trip via exportDraftPack / parsePuzzlePack preserves all KataGo variation metadata
  const roundTripped = parsePuzzlePack(exportDraftPack(pack.puzzles));
  assert.deepEqual(roundTripped, pack);

  // Percentage-mode candidate with a crushed losing move (0.5%) must NOT be mis-scaled x100
  const pctPack = importCandidatePack([candidate({
    winrateDrop: 15,
    topGap: 2,
    scoreLoss: 4,
    rightMoves: [{ x: 4, y: 4, winrate: 25 }],
    wrongMoves: [{ x: 5, y: 5, winrate: 0.5 }],
  })]);
  assert.equal(pctPack.puzzles[0].winrateDrop, 15);
  assert.equal(pctPack.puzzles[0].wrongMoves[0].winrate, 0.5);

  // scoreDrop: null from Colab does not crash import
  const nullScorePack = importCandidatePack([{ ...colabEntry, scoreDrop: null }]);
  assert.equal(nullScorePack.puzzles[0].scoreLoss, 0);
});

test('replayVariation plays numbered PV moves and removes captured stones', () => {
  // 9x9 corner: Black at A9 (0,0), White at B9 (1,0); White plays A8 (0,1) capturing A9
  const replayed = replayVariation(
    9,
    [{ x: 0, y: 0, color: 'B' }, { x: 1, y: 0, color: 'W' }],
    'W',
    ['A8', 'C7'],
    2
  );
  assert.equal(replayed.some(s => s.x === 0 && s.y === 0), false);
  const move1 = replayed.find(s => s.x === 0 && s.y === 1);
  const move2 = replayed.find(s => s.x === 2 && s.y === 2);
  assert.deepEqual(move1, { x: 0, y: 1, color: 'W', moveIndex: 1 });
  assert.deepEqual(move2, { x: 2, y: 2, color: 'B', moveIndex: 2 });
});

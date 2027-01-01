import test from 'node:test';
import assert from 'node:assert/strict';
import { de } from '../src/i18n/de.ts';
import { en } from '../src/i18n/en.ts';
import { zh } from '../src/i18n/zh.ts';
import {
  applyMove,
  createPosition,
  getNodePosition,
  replayMoves,
  type GameMove,
} from '../src/lib/goEngine.ts';
import { replayPositionWithCaptures } from '../src/lib/goScoring.ts';
import { exportGameToSgf, parseSgf } from '../src/lib/sgf.ts';
import {
  buildFootprintTimeline,
  buildLessonSessionKey,
  buildLessonSummaryId,
  computeWeeklyClassPlay,
  hydrateSummaryPuzzleSnapshot,
  normalizeSessionDate,
  resolveClassTab,
  sanitizeHttpUrl,
  serializeSummaryPuzzleSnapshot,
} from '../src/lib/studentClassState.ts';
import { fromAcademyPuzzle, isSolvable, judgeStudentMove } from '../src/lib/warmupAdapter.ts';
import type { LessonSummaryDoc } from '../src/types/models.ts';
import type { GameDoc } from '../types/phase3.ts';
import type { VariationMoveNode } from '../src/types/puzzle.ts';

function makeDeepTree(plies: number): VariationMoveNode[] {
  let current: VariationMoveNode | null = null;
  for (let i = plies - 1; i >= 0; i -= 1) {
    current = {
      color: i % 2 === 0 ? 'B' : 'W',
      x: (i % 7) + 1,
      y: Math.floor(i / 7) + 1,
      outcome: 'right',
      children: current ? [current] : [],
    };
  }
  return current ? [current] : [];
}

function makeFakeGame(overrides: Partial<GameDoc>): GameDoc {
  return {
    id: overrides.id ?? 'g1',
    classId: overrides.classId ?? 'cls-a',
    boardSize: 9,
    handicap: 0,
    komi: 6.5,
    status: 'finished',
    blackUid: 'stu-1',
    blackName: 'Alice',
    whiteUid: 'stu-2',
    whiteName: 'Bob',
    toPlay: 'B',
    moves: [],
    consecutivePasses: 0,
    result: 'B+2.5',
    sgf: '(;FF[4]GM[1]CA[UTF-8]SZ[9]KM[6.5]PB[Alice]PW[Bob]RE[B+2.5])',
    reviewRequested: false,
    reviewedAt: null,
    version: 1,
    createdAt: null,
    updatedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

test('Counterexample 1: ClassPage tab resolution & role-aware legacy URL compatibility', () => {
  // Student default: offline -> homework, live -> live
  assert.equal(resolveClassTab({ rawTab: null, isTeacher: false, isLive: false }), 'homework');
  assert.equal(resolveClassTab({ rawTab: null, isTeacher: false, isLive: true }), 'live');

  // Teacher default: live
  assert.equal(resolveClassTab({ rawTab: null, isTeacher: true, isLive: false }), 'live');

  // Legacy URL aliases by role
  assert.equal(resolveClassTab({ rawTab: 'workbook', isTeacher: false, isLive: false }), 'homework');
  assert.equal(resolveClassTab({ rawTab: 'workbook', isTeacher: true, isLive: false }), 'homework');
  assert.equal(resolveClassTab({ rawTab: 'fourth', isTeacher: false, isLive: false }), 'footprint');
  assert.equal(resolveClassTab({ rawTab: 'fourth', isTeacher: true, isLive: false }), 'admin');

  // Student attempting ?tab=admin falls back cleanly to student default
  assert.equal(resolveClassTab({ rawTab: 'admin', isTeacher: false, isLive: false }), 'homework');
  assert.equal(resolveClassTab({ rawTab: 'admin', isTeacher: false, isLive: true }), 'live');
  assert.equal(resolveClassTab({ rawTab: 'admin', isTeacher: true, isLive: false }), 'admin');
});

test('Counterexample 2: Idempotent per-session lesson summaries & deep-tree template-delete resilience', () => {
  // Same session date + same lecture produces identical summary ID (idempotent!)
  const id1 = buildLessonSummaryId({ sessionDate: '2027-01-01', sourceLectureId: 'lec-Ladder' });
  const id2 = buildLessonSummaryId({ sessionDate: '2027-01-01', sourceLectureId: 'lec-Ladder' });
  assert.equal(id1, id2);

  // Next week creates a distinct summary ID so old summaries are never overwritten
  const idWeek2 = buildLessonSummaryId({ sessionDate: '2027-01-08', sourceLectureId: 'lec-Ladder' });
  assert.notEqual(id1, idWeek2);
  assert.notEqual(
    buildLessonSessionKey({ sessionDate: '2027-01-01', sourceLectureId: 'lec-Ladder' }),
    buildLessonSessionKey({ sessionDate: '2027-01-08', sourceLectureId: 'lec-Ladder' })
  );

  // Self-contained snapshot with 10-ply deep tree serializes via movesJson (ADR-004)
  // and hydrates cleanly into student-gradeable puzzle even if source lecture/pool doc is deleted!
  const deepSnap = serializeSummaryPuzzleSnapshot({
    id: 'pool-p1',
    title: 'Deep Tesuji',
    boardSize: 9,
    toPlay: 'B',
    objective: 'Black to live',
    stones: [{ x: 0, y: 0, color: 'B' }],
    moves: makeDeepTree(10),
    unlistedMoves: 'wrong',
  });
  assert.equal(deepSnap.moves, undefined);
  assert.ok(typeof deepSnap.movesJson === 'string' && deepSnap.movesJson.length > 0);

  const hydrated = hydrateSummaryPuzzleSnapshot(deepSnap);
  const wp = fromAcademyPuzzle(hydrated);
  assert.equal(wp.moves.length, 1);
  const rightVerdict = judgeStudentMove(wp.unlistedPolicy, wp.moves, 1, 1);
  assert.equal(rightVerdict.kind, 'right');

  // Timeline keeps BOTH Lesson #1 and Lesson #2 chronologically and deduplicates legacy lectures
  const s1: LessonSummaryDoc = {
    id: id1,
    classId: 'cls-a',
    sessionKey: '2027-01-01__lec-1',
    sessionDate: '2027-01-01',
    title: 'Lesson 1',
    teacherNotes: 'Takeaway 1',
    sourceLectureId: 'lec-1',
    puzzleSnapshots: [deepSnap],
    reviewedGames: [],
    publishedBy: 'teacher-1',
    publishedAt: null,
    updatedAt: null,
  };
  const s2: LessonSummaryDoc = {
    ...s1,
    id: idWeek2,
    sessionKey: '2027-01-08__lec-2',
    sessionDate: '2027-01-08',
    title: 'Lesson 2',
    teacherNotes: 'Takeaway 2',
    sourceLectureId: 'lec-2',
  };
  const timeline = buildFootprintTimeline(
    [s1, s2],
    [
      { id: 'lec-1', title: 'Modified Template Name', teacherNotes: 'Changed', puzzleIds: ['pool-p1'] },
      { id: 'lec-legacy', title: 'Older Legacy Lesson', teacherNotes: 'Legacy', puzzleIds: [] },
    ]
  );
  assert.deepEqual(
    timeline.map((e) => e.title),
    ['Lesson 2', 'Lesson 1', 'Older Legacy Lesson']
  );
  // Proof that editing source template did NOT mutate archived Lesson 1 title/notes
  assert.equal(timeline[1].teacherNotes, 'Takeaway 1');
});

test('Counterexample 2b: Weekly class play counts strictly this week, this class, and this student', () => {
  const weekStartMs = Date.UTC(2026, 11, 28, 0, 0, 0);
  const games: GameDoc[] = [
    // This week, class A, student is Black -> counts!
    makeFakeGame({
      id: 'g-this-week-b',
      classId: 'cls-a',
      blackUid: 'stu-1',
      whiteUid: 'stu-2',
      finishedAt: { toMillis: () => weekStartMs + 3600_000 } as GameDoc['finishedAt'],
    }),
    // This week, class A, student is White -> counts!
    makeFakeGame({
      id: 'g-this-week-w',
      classId: 'cls-a',
      blackUid: 'stu-2',
      whiteUid: 'stu-1',
      finishedAt: { toMillis: () => weekStartMs + 7200_000 } as GameDoc['finishedAt'],
    }),
    // Last week -> does NOT count for this week, DOES count for totalFinishedInClass
    makeFakeGame({
      id: 'g-last-week',
      classId: 'cls-a',
      blackUid: 'stu-1',
      whiteUid: 'stu-2',
      finishedAt: { toMillis: () => weekStartMs - 1000 } as GameDoc['finishedAt'],
    }),
    // Different class -> must NEVER leak into Class A homework progress!
    makeFakeGame({
      id: 'g-other-class',
      classId: 'cls-b',
      blackUid: 'stu-1',
      whiteUid: 'stu-3',
      finishedAt: { toMillis: () => weekStartMs + 1000 } as GameDoc['finishedAt'],
    }),
    // Active game -> surfaced in activeOrScheduled
    makeFakeGame({
      id: 'g-active',
      classId: 'cls-a',
      status: 'active',
      result: null,
      sgf: null,
      blackUid: 'stu-1',
      whiteUid: 'stu-2',
    }),
  ];

  const stats = computeWeeklyClassPlay({
    games,
    uid: 'stu-1',
    classId: 'cls-a',
    weekStartMs,
  });
  assert.equal(stats.completedThisWeek, 2);
  assert.equal(stats.totalFinishedInClass, 3);
  assert.deepEqual(
    stats.activeOrScheduled.map((g) => g.id),
    ['g-active']
  );
});

test('Counterexample 3: 9x9 Capture Go (target=3) captures 3 stones, exports SGF, and replays cleanly', () => {
  // Construct a legal 9x9 sequence where Black captures 3 connected White stones on the top edge:
  // White plays (0,0), (1,0), (2,0); Black surrounds (0,1), (1,1), (2,1), and finishes with (3,0)!
  const moves: GameMove[] = [
    { type: 'play', color: 'B', x: 0, y: 1 },
    { type: 'play', color: 'W', x: 0, y: 0 },
    { type: 'play', color: 'B', x: 1, y: 1 },
    { type: 'play', color: 'W', x: 1, y: 0 },
    { type: 'play', color: 'B', x: 2, y: 1 },
    { type: 'play', color: 'W', x: 2, y: 0 },
    { type: 'play', color: 'B', x: 3, y: 0 }, // Captures all 3 White stones -> B+C!
  ];

  const replayed = replayPositionWithCaptures(9, moves, 0);
  assert.equal(replayed.blackCaptures, 3);
  assert.equal(replayed.whiteCaptures, 0);
  assert.equal(replayed.board[0][0], null);
  assert.equal(replayed.board[0][1], null);
  assert.equal(replayed.board[0][2], null);

  const sgf = exportGameToSgf({
    boardSize: 9,
    handicap: 0,
    komi: 0,
    ruleset: 'chinese',
    moves,
    blackName: 'StudentA',
    whiteName: 'StudentB',
    result: 'B+C',
  });
  const parsed = parseSgf(sgf);
  assert.equal(parsed.metadata.result, 'B+C');
  let cursor = parsed.tree.nodes[parsed.tree.rootNodeId];
  let count = 0;
  while (cursor.children[0]) {
    cursor = parsed.tree.nodes[cursor.children[0]];
    count += 1;
    const pos = getNodePosition(parsed.tree, cursor.id, { allowResumeAfterPasses: true });
    assert.equal(pos.boardSize, 9);
  }
  assert.equal(count, moves.length);
});

test('Counterexample 4: pass -> pass -> resume -> play -> finish SGF exports and replays without crashing', () => {
  const moves: GameMove[] = [
    { type: 'play', color: 'B', x: 2, y: 2 },
    { type: 'play', color: 'W', x: 6, y: 6 },
    { type: 'pass', color: 'B' },
    { type: 'pass', color: 'W' },
    // Resumed after two consecutive passes!
    { type: 'play', color: 'B', x: 2, y: 6 },
    { type: 'play', color: 'W', x: 6, y: 2 },
    { type: 'pass', color: 'B' },
    { type: 'pass', color: 'W' },
  ];

  // Engine replays cleanly with allowResumeAfterPasses
  const endPos = replayMoves(9, moves, 0, { allowResumeAfterPasses: true });
  assert.equal(endPos.board[6][2], 'B');
  assert.equal(endPos.board[2][6], 'W');

  // Also test step-by-step resume logic used by submitGameMove
  const beforeResume = replayMoves(9, moves.slice(0, 4), 0, { allowResumeAfterPasses: true });
  assert.equal(beforeResume.finished, true);
  const afterResume = applyMove(
    { ...beforeResume, consecutivePasses: 0, finished: false, previousBoardKey: null },
    moves[4],
    { allowResumeAfterPasses: true }
  );
  assert.equal(afterResume.finished, false);
  assert.equal(afterResume.board[6][2], 'B');

  // Export SGF and re-parse + walk EVERY node like ClassReviewPage & LiveClassroomStage do
  const sgf = exportGameToSgf({
    boardSize: 9,
    handicap: 0,
    komi: 6.5,
    ruleset: 'chinese',
    moves,
    blackName: 'StudentA',
    whiteName: 'StudentB',
    result: 'B+3.5',
  });
  const parsed = parseSgf(sgf);
  let node = parsed.tree.nodes[parsed.tree.rootNodeId];
  let visited = 0;
  while (node) {
    const pos = getNodePosition(parsed.tree, node.id, { allowResumeAfterPasses: true });
    assert.equal(pos.boardSize, 9);
    visited += 1;
    const nextId = node.children[0];
    if (!nextId) break;
    node = parsed.tree.nodes[nextId];
  }
  assert.equal(visited, moves.length + 1);
  // Ensure fresh createPosition isn't mutated
  assert.equal(createPosition(9, 0).board[2][2], null);
});

test('Audit P1 regressions: legacy unmarked tree snapshot, contradicting otherMoves, 7-ply movesJson cap, URL XSS guard & sessionDate normalization', () => {
  // P1-2a: legacy unmarked tree with outcome only in rightMoves survives snapshot round-trip
  const legacySnap = serializeSummaryPuzzleSnapshot({
    id: 'legacy-1',
    title: 'Legacy',
    boardSize: 9,
    toPlay: 'B',
    objective: 'Black to play',
    stones: [{ x: 0, y: 0, color: 'B' }],
    moves: [{ color: 'B', x: 2, y: 2, children: [] }],
    rightMoves: [{ x: 2, y: 2 }],
    wrongMoves: [],
  });
  const legacyHydrated = hydrateSummaryPuzzleSnapshot(legacySnap);
  assert.equal(isSolvable(fromAcademyPuzzle(legacyHydrated)), true);

  // P1-2b: contradicting otherMoves stays preserved so ADR-012 refuses grading
  const conflictSnap = serializeSummaryPuzzleSnapshot({
    id: 'conflict-1',
    title: 'Conflict',
    boardSize: 9,
    toPlay: 'B',
    objective: 'Black to play',
    stones: [{ x: 0, y: 0, color: 'B' }],
    moves: [{ color: 'B', x: 2, y: 2, outcome: 'right', children: [] }],
    otherMoves: [{ color: 'B', x: 3, y: 3, outcome: 'right', children: [] }],
  });
  assert.ok(conflictSnap.otherMovesJson);
  const conflictHydrated = hydrateSummaryPuzzleSnapshot(conflictSnap);
  assert.equal(isSolvable(fromAcademyPuzzle(conflictHydrated)), false);

  // P1-2c: 7-ply tree inside puzzleSnapshots uses movesJson (respecting Firestore 20-level cap)
  const sevenPlySnap = serializeSummaryPuzzleSnapshot({
    id: 'deep-7',
    title: '7-ply',
    boardSize: 9,
    toPlay: 'B',
    objective: '',
    stones: [{ x: 0, y: 0, color: 'B' }],
    moves: makeDeepTree(7),
  });
  assert.equal(sevenPlySnap.moves, undefined);
  assert.ok(sevenPlySnap.movesJson);

  // P1-6: sanitizeHttpUrl blocks javascript: / data: XSS schemes
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeHttpUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(sanitizeHttpUrl('https://internetgoschool.com/course'), 'https://internetgoschool.com/course');

  // P1-5: malformed short sessionDate normalizes to strict YYYY-MM-DD
  assert.match(normalizeSessionDate('2027-01'), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(normalizeSessionDate('2027-01-08'), '2027-01-08');
});

test('ADR-001 guard: zero AI / KataGo / MCTS / PV / winrate wording in student-facing EN/DE/ZH copy', () => {
  const forbidden = /\b(?:AI|KataGo|MCTS|PV|winrate)\b/i;

  const dicts = { en, de, zh };
  for (const [lang, dict] of Object.entries(dicts)) {
    const studentStrings: Array<[string, string]> = [
      ['home.welcomeSubtitle', dict.home.welcomeSubtitle],
      ['home.quickNotesBtn', dict.home.quickNotesBtn],
      ['home.quickPlayBtn', dict.home.quickPlayBtn],
      ['home.quickGrowthBtn', dict.home.quickGrowthBtn],
      ['home.liveClassBannerBtn', dict.home.liveClassBannerBtn],
      ['home.noClassesStudentTitle', dict.home.noClassesStudentTitle],
      ['home.noClassesStudentDesc', dict.home.noClassesStudentDesc],
      ['classPage.tabs.live', dict.classPage.tabs.live],
      ['classPage.tabs.workbook', dict.classPage.tabs.workbook],
      ['classPage.tabs.games', dict.classPage.tabs.games],
      ['classPage.tabs.growth', dict.classPage.tabs.growth],
      ['classPage.session.studentOfflineTitle', dict.classPage.session.studentOfflineTitle],
      ['classPage.session.studentOfflineDesc', dict.classPage.session.studentOfflineDesc],
      ['classPage.warmup.runner.readyHeading', dict.classPage.warmup.runner.readyHeading],
      ['classPage.warmup.runner.readySubtitle', dict.classPage.warmup.runner.readySubtitle],
      ['classPage.warmup.runner.katagoNote', dict.classPage.warmup.runner.katagoNote],
    ];

    for (const [key, value] of studentStrings) {
      assert.doesNotMatch(
        value,
        forbidden,
        `${lang}.${key} leaked forbidden engine wording: "${value}"`
      );
      assert.ok(
        value.length <= 90,
        `${lang}.${key} exceeds concise student copy budget (${value.length} chars): "${value}"`
      );
    }
  }
});

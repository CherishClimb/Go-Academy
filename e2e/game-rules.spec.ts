/**
 * Every change of a game that the security rules allow, and the nearest ones they must refuse.
 *
 * Firestore stops after 1000 rule expressions and then refuses the write. Regression: a class
 * teacher could not close finished games or decide an early-ended one, because the rules for both
 * stood at the end of a long chain that looked up the teacher again and again.
 */
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { seedAuthUser, setFsDoc, setRules, updateFsDocAsUser } from './helpers/emulator';
import { seedAcademy } from './helpers/session';

type Fields = Record<string, unknown>;

/** Expressions that must be left over for every change. */
const SPARE = 200;
const RULES = readFileSync('firestore.rules', 'utf8');

/** The real rules, with `SPARE` extra expressions (one per list element) before every game update. */
function rulesWithLessRoom(): string {
  const games = RULES.indexOf('match /games/{gameId}');
  const update = 'allow update: if ';
  const at = RULES.indexOf(update, games) + update.length;
  expect(games > 0 && at > games).toBe(true);
  return `${RULES.slice(0, at)}[${Array(SPARE).fill(0).join(',')}].size() > 0 && ${RULES.slice(at)}`;
}

test.afterAll(() => setRules(RULES));

const clock = { blackMainSec: 600, whiteMainSec: 600, blackPeriods: 3, whitePeriods: 3, lastMoveAtMs: null };
const scoring = {
  deadStones: [], blackAgreed: false, whiteAgreed: false, useEstimate: true, disputeRequested: false,
  blackTotal: 40, whiteTotal: 41, resultPreview: 'W+1',
};
const play = (color: string, x: number, y: number) => ({ type: 'play', color, x, y });
const B1 = play('B', 2, 2);
const W1 = play('W', 6, 6);
const end = { status: 'finished', sgf: '(;SZ[9])' };
const FINISHED = ['updatedAt', 'finishedAt'];

test('game rules: allowed changes pass with room to spare, all others are refused', async () => {
  const academy = await seedAcademy();
  const { teacher, a, b } = academy;
  const person = async (name: string, role: 'teacher' | 'student' | 'admin') =>
    (await seedAuthUser({
      email: `${name}@fwga.test`, password: 'Password123!', displayName: name, realName: name, role, rank: '10k',
    })).idToken;
  const tokens: Record<string, string> = {
    teacher: teacher.idToken, black: a.idToken, white: b.idToken,
    admin: await person('admin', 'admin'),
    otherTeacher: await person('other-teacher', 'teacher'),
    outsider: await person('outsider', 'student'),
  };
  // One more member of the class who plays in none of the games.
  const member = await seedAuthUser({
    email: 'member@fwga.test', password: 'Password123!', displayName: 'member', realName: 'member', role: 'student', rank: '10k',
  });
  tokens.member = member.idToken;
  await setFsDoc(`classes/${academy.classId}`, {
    name: 'Class A', teacherId: teacher.uid, studentIds: [a.uid, b.uid, member.uid],
  });

  const now = new Date(Date.now() - 60_000);
  // Every optional field is present: the most expensive document to check.
  const base: Fields = {
    schemaVersion: 1, classId: academy.classId, boardSize: 9, ruleset: 'chinese', captureTarget: null,
    handicap: 0, komi: 7.5, timeControl: { mainSec: 600, byoYomiSec: 30, byoYomiPeriods: 3 }, clock,
    scoring: null, status: 'active', sessionType: 'in_class', scheduledTime: null, pairedByTeacher: true,
    blackUid: a.uid, blackName: a.name, whiteUid: b.uid, whiteName: b.name, toPlay: 'B', moves: [B1, W1],
    consecutivePasses: 0, endRequestedBy: null, endRequestUnfinished: false, endedEarlyUnfinished: false,
    judgedSummary: null, result: null, sgf: null, reviewRequested: false, reviewedAt: null, version: 3,
    createdAt: now, updatedAt: now, finishedAt: null,
  };
  const states: Record<string, Fields> = {
    active: {},
    onePass: { moves: [B1, { type: 'pass', color: 'W' }], consecutivePasses: 1 },
    capture: { captureTarget: 1, komi: 0 },
    asked: { endRequestedBy: 'W' },
    scoring: { status: 'scoring', scoring, consecutivePasses: 2 },
    scheduled: { status: 'scheduled', moves: [] },
    open: { status: 'open', moves: [], whiteUid: null, whiteName: null, pairedByTeacher: false },
    finished: { ...end, result: 'B+R', finishedAt: now },
    pending: { ...end, result: 'Pending', finishedAt: now, endedEarlyUnfinished: true, reviewRequested: true },
    early: {
      ...end, result: 'B+3.5', finishedAt: now, endedEarlyUnfinished: true, reviewRequested: true,
      judgedSummary: { winner: 'B', margin: 3.5, source: 'local' },
    },
    cancelled: { status: 'cancelled' },
  };

  const move = { moves: [B1, W1, play('B', 2, 6)], toPlay: 'W' };
  const toScoring = {
    moves: [B1, { type: 'pass', color: 'W' }, { type: 'pass', color: 'B' }],
    toPlay: 'W', consecutivePasses: 2, status: 'scoring', scoring,
  };
  const resume = { status: 'active', consecutivePasses: 0, scoring: null, clock };
  const verdict = { ...end, endRequestedBy: null, scoring: null, clock, result: 'W+Adj', reviewRequested: false };
  const agreeEnd = {
    ...end, endRequestedBy: null, endRequestUnfinished: false, endedEarlyUnfinished: true, scoring: null, clock,
    judgedSummary: { winner: 'B', margin: 3.5, source: 'local' }, result: 'B+3.5', reviewRequested: true,
  };
  const scored = { ...end, scoring, result: 'W+1' };
  const openScoring = { status: 'scoring', endRequestedBy: null, scoring, clock };
  const cancel = { status: 'cancelled' };
  const reviewed = { reviewRequested: false };
  const REVIEWED = ['updatedAt', 'reviewedAt'];

  type Case = [who: string, state: string, patch: Fields, times?: readonly string[]];
  const allowed: Case[] = [
    ['black', 'active', move],
    ['black', 'onePass', toScoring],
    ['black', 'capture', { ...move, ...end, result: 'B+C' }, FINISHED],
    ['black', 'active', { endRequestedBy: 'B', endRequestUnfinished: true }],
    ['white', 'asked', { endRequestedBy: null, endRequestUnfinished: false }],
    ['black', 'asked', agreeEnd, FINISHED],
    ['black', 'active', { ...end, result: 'W+R', clock }, FINISHED],
    ['white', 'scoring', { ...end, result: 'B+R', scoring: null, clock }, FINISHED],
    ['white', 'active', { ...end, result: 'W+T', clock }, FINISHED],
    ['white', 'scoring', { scoring: { ...scoring, whiteAgreed: true } }],
    ['white', 'scoring', resume],
    ['white', 'scoring', scored, FINISHED],
    ['white', 'scheduled', { scheduledTime: 'Sa 15:00' }],
    ['white', 'scheduled', { status: 'active', clock }],
    ['white', 'open', { whiteUid: b.uid, whiteName: b.name, status: 'active', clock }],
    ['black', 'open', cancel],
    ['white', 'finished', { reviewRequested: true }],
  ];
  for (const staff of ['teacher', 'admin']) {
    allowed.push(
      [staff, 'scheduled', { scheduledTime: 'Sa 15:00' }],
      [staff, 'scheduled', { status: 'active', clock }],
      [staff, 'scheduled', cancel],
      [staff, 'open', cancel],
      [staff, 'active', cancel],
      [staff, 'active', openScoring],
      [staff, 'active', verdict, FINISHED],
      [staff, 'active', { ...end, result: 'W+T', clock }, FINISHED],
      [staff, 'scoring', { scoring: { ...scoring, deadStones: ['2,2'] } }],
      [staff, 'scoring', resume],
      [staff, 'scoring', scored, FINISHED],
      [staff, 'scoring', verdict, FINISHED],
      [staff, 'scoring', cancel],
      [staff, 'pending', openScoring],
      [staff, 'pending', verdict],
      [staff, 'early', openScoring],
      [staff, 'early', verdict],
      [staff, 'finished', reviewed, REVIEWED],
      [staff, 'pending', reviewed, REVIEWED],
    );
  }

  const refused: Case[] = [
    ['white', 'active', move], // not their turn
    ['teacher', 'active', move],
    ['black', 'active', { ...move, moves: [W1, B1, play('B', 2, 6)] }], // earlier moves rewritten
    ['black', 'active', { ...move, moves: [B1, W1, play('B', 9, 0)] }], // off the board
    ['black', 'active', { ...move, version: 9 }],
    ['black', 'active', { ...move, komi: 0 }],
    ['black', 'active', { ...move, extra: 1 }],
    ['black', 'active', { ...move, whiteUid: member.uid }],
    ['black', 'active', { ...move, ...end, result: 'B+C' }, FINISHED], // not a capture game
    ['black', 'active', { ...end, result: 'B+R' }, FINISHED], // the other side resigns
    ['black', 'active', cancel],
    ['black', 'active', openScoring],
    ['black', 'active', verdict, FINISHED],
    ['black', 'active', { endRequestedBy: 'W' }], // in the opponent's name
    ['white', 'asked', agreeEnd, FINISHED], // agrees to their own request
    ['black', 'pending', verdict],
    ['black', 'pending', openScoring],
    ['black', 'finished', reviewed, REVIEWED], // only staff closes a game
    ['black', 'finished', { result: 'W+R' }],
    ['black', 'finished', move],
    ['black', 'scheduled', cancel],
    ['black', 'scheduled', { status: 'active', clock, blackName: 'X' }],
    ['black', 'open', { whiteUid: a.uid, whiteName: a.name, status: 'active', clock }], // joins own game
    ['white', 'open', cancel],
    ['teacher', 'finished', verdict], // a normal result stands
    ['teacher', 'finished', openScoring],
    ['teacher', 'finished', { ...reviewed, result: 'W+R' }, REVIEWED],
    ['teacher', 'active', reviewed, REVIEWED],
    ['teacher', 'early', { ...verdict, judgedSummary: null }],
    ['teacher', 'cancelled', { status: 'active' }],
    ['teacher', 'scoring', { ...cancel, result: 'B+1' }],
    ['member', 'active', { ...end, result: 'W+T', clock }, FINISHED],
    ['member', 'scoring', { scoring }],
    ['member', 'finished', { reviewRequested: true }],
    ['member', 'scheduled', { scheduledTime: 'x' }],
  ];
  for (const stranger of ['otherTeacher', 'outsider']) {
    refused.push(
      [stranger, 'active', cancel],
      [stranger, 'active', verdict, FINISHED],
      [stranger, 'scoring', scored, FINISHED],
      [stranger, 'scheduled', { status: 'active', clock }],
      [stranger, 'open', { whiteUid: b.uid, whiteName: b.name, status: 'active', clock }],
      [stranger, 'pending', verdict],
      [stranger, 'finished', reviewed, REVIEWED],
    );
  }

  const wrong: string[] = [];
  for (const [list, mayPass] of [[allowed, true], [refused, false]] as const) {
    await setRules(mayPass ? rulesWithLessRoom() : RULES);
    await Promise.all(list.map(async ([who, state, patch, times], i) => {
      const id = `${mayPass ? 'yes' : 'no'}-${i}`;
      await setFsDoc(`games/${id}`, { ...base, ...states[state], id });
      const refusal = await updateFsDocAsUser(`games/${id}`, tokens[who], { version: 4, ...patch }, times);
      const name = `${who}, ${state} game: ${Object.keys(patch).join(' ')} ${patch.status ?? ''}`;
      // A refusal has to come from a condition, never from the limit.
      if (refusal?.includes('maximum of 1000')) wrong.push(`limit reached: ${name}`);
      else if (mayPass && refusal) wrong.push(`refused: ${name}`);
      else if (!mayPass && !refusal) wrong.push(`accepted: ${name}`);
    }));
  }
  console.log(`  ${allowed.length} allowed and ${refused.length} refused changes, ${SPARE} expressions to spare`);
  expect(wrong).toEqual([]);
});

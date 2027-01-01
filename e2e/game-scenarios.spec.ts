/**
 * Games in every end state, at class scale, in real browser windows against the local emulators.
 * Regression notes name the fault each step reproduced before its fix.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { getFsDoc, listFsDocs, setFsDoc } from './helpers/emulator';
import {
  answerDialog, playAt, seedAcademy, withSessions, type Academy,
} from './helpers/session';
import {
  buildCorpus, CAPTURE_ONE, CAPTURE_THREE, CORPUS_DIR, exportCorpus, NEWEST_UPDATE_MS, seedCorpus,
  verifySgf,
} from './seed-game-corpus.mjs';

type Game = Record<string, any>;

const LIVE_LIMIT = 60;
const corpus: Game[] = buildCorpus().map((entry: { game: Game }) => entry.game);
const corpusGame = (id: string): Game => {
  const game = corpus.find((g) => g.id === id);
  if (!game) throw new Error(`No corpus game ${id}`);
  return game;
};
const readGame = (id: string) => getFsDoc(`games/${id}`);

/** A corpus position, now played by the two real students. */
async function seedForStudents(academy: Academy, id: string, fields: Game = {}): Promise<string> {
  const now = new Date();
  await setFsDoc(`games/${id}`, {
    ...corpusGame(id),
    classId: academy.classId,
    blackUid: academy.a.uid,
    blackName: academy.a.name,
    whiteUid: academy.b.uid,
    whiteName: academy.b.name,
    createdAt: now,
    updatedAt: now,
    ...fields,
  });
  return id;
}

const roomUrl = (academy: Academy, id: string) => `/academy/class/${academy.classId}/game/${id}`;
const tabUrl = (academy: Academy, tab: string) => `/academy/class/${academy.classId}?tab=${tab}`;
const button = (page: Page | Locator, name: string | RegExp) => page.getByRole('button', { name });
const ids = (cards: Locator) =>
  cards.evaluateAll((els) => els.map((el) => el.getAttribute('data-game-id')!));

/** The stored SGF parses strictly, replays to the stored moves and carries the stored result. */
async function expectValidSgf(id: string): Promise<Game> {
  const game = await readGame(id);
  const { result } = verifySgf(game.sgf, { ...game, id });
  expect(result).toBe(game.result === 'Pending' ? '?' : game.result);
  return game;
}

/** Entries of a ZIP written without compression, which is what the app produces. */
function readStoredZip(file: string): Array<{ name: string; text: string }> {
  const bytes = readFileSync(file);
  const entries: Array<{ name: string; text: string }> = [];
  for (let at = 0; bytes.readUInt32LE(at) === 0x04034b50; ) {
    expect(bytes.readUInt16LE(at + 8), 'stored, not compressed').toBe(0);
    const size = bytes.readUInt32LE(at + 18);
    const nameLength = bytes.readUInt16LE(at + 26);
    const dataAt = at + 30 + nameLength + bytes.readUInt16LE(at + 28);
    entries.push({
      name: bytes.toString('utf8', at + 30, at + 30 + nameLength),
      text: bytes.toString('utf8', dataAt, dataAt + size),
    });
    at = dataAt + size;
  }
  return entries;
}

test('in class: Capture Go ends at once for target 3 (B+C) and target 1 (W+C), then opens on the big board', async ({ browser }) => {
  const academy = await seedAcademy({ captureGoTarget: 3 });
  const { teacher, a, b } = academy;
  await withSessions(browser, [teacher, a, b], async (t, pa, pb) => {
    await t.goto(tabUrl(academy, 'live'));
    await button(t, /开始上课/).first().click();
    await Promise.all([pa.goto(tabUrl(academy, 'live')), pb.goto(tabUrl(academy, 'live'))]);
    await button(t, /课上对弈/).click();

    const playOut = async (target: number, moves: Array<{ x: number; y: number }>, winner: string) => {
      const selects = t.locator('select');
      const count = await selects.count();
      await selects.nth(count - 2).selectOption(a.uid);
      await selects.nth(count - 1).selectOption(b.uid);
      await button(t, String(target)).and(t.getByText(String(target), { exact: true })).click();
      await button(t, /开始此组课上对弈/).click();
      for (const page of [pa, pb]) {
        await expect(page.getByText(`先吃满 ${target} 个棋子获胜`)).toBeVisible();
        await expect(page.getByText('第 0 手')).toBeVisible();
      }
      for (const [i, move] of moves.entries()) {
        await playAt(i % 2 === 0 ? pa : pb, move.x, move.y);
        for (const page of [pa, pb]) await expect(page.getByText(`第 ${i + 1} 手`)).toBeVisible();
      }
      for (const page of [pa, pb]) {
        await expect(page.getByText(`${winner} 先吃满 ${target} 子获胜`)).toBeVisible();
      }
    };
    await playOut(3, CAPTURE_THREE, a.name);
    await playOut(1, CAPTURE_ONE, b.name);

    const stored = await listFsDocs('games');
    const games = await Promise.all(stored.map((d) => expectValidSgf(d.name.split('/').pop()!)));
    expect(games.map((g) => `${g.captureTarget} ${g.result}`).sort()).toEqual(['1 W+C', '3 B+C']);

    const asked = answerDialog(t, true);
    await button(t, /推上大棋盘讲评/).first().click();
    await asked;
    await expect(pa.getByRole('img', { name: 'StudentA vs StudentB (W+C)' })).toBeVisible();
  });
});

test('in class: 25 boards at once, close all finished leaves the other games alone', async ({ browser }) => {
  const academy = await seedAcademy({ isLive: true });
  const inClass = (g: Game) => g.sessionType === 'in_class';
  const games: Game[] = await seedCorpus(academy.classId, { only: inClass });
  expect(games).toHaveLength(25);
  const finished = games.filter((g) => g.status === 'finished').map((g) => g.id);
  const open = games.filter((g) => g.status !== 'finished').map((g) => g.id);
  // A 26th, cancelled, must never show up.
  await setFsDoc('games/in-99-cancelled', {
    ...corpusGame('in-07-active-9x9'), id: 'in-99-cancelled', classId: academy.classId, status: 'cancelled',
  });
  await setFsDoc(`classes/${academy.classId}/classroom/live`, {
    mode: 'play', title: '课上对弈', boardSize: 9, toPlay: 'B', baseStones: [], trialMoves: [],
    markers: [], handRaises: [], updatedBy: academy.teacher.uid, updatedAt: new Date(),
  });

  await withSessions(browser, [academy.teacher], async (t) => {
    const boards = t.getByTestId('match-board');
    const openMonitor = async () => {
      const started = Date.now();
      await t.goto(tabUrl(academy, 'live'));
      await expect(boards.first()).toBeVisible();
      return Date.now() - started;
    };
    const ms = await openMonitor();
    await expect(boards).toHaveCount(25);
    console.log(`  monitor with 25 boards: first board after ${ms} ms (development server)`);
    await expect(t.getByText('全班实时对局监控 (25)')).toBeVisible();
    await expect(button(t, `关闭全部已结束 (${finished.length})`)).toBeVisible();
    expect((await ids(boards)).sort()).toEqual([...finished, ...open].sort());
    await expect(t.getByText('争议待裁定')).toHaveCount(1);
    await expect(t.getByText('待老师判胜负').first()).toBeVisible();

    const disputed = t.locator('[data-game-id="in-13-scoring-dispute"]');
    await disputed.getByRole('link', { name: /放大 \/ 裁定/ }).click();
    await expect(t.getByText('老师裁定面板')).toBeVisible();
    await openMonitor();

    // Regression: one click on the small ✕ used to cancel a running game without asking.
    const running = t.locator('[data-game-id="in-07-active-9x9"]');
    const question = answerDialog(t, false);
    await button(running, /关闭/).click();
    expect(await question).toContain('不计结果');
    expect((await readGame('in-07-active-9x9')).status).toBe('active');

    await button(t, /关闭全部已结束/).click();
    await expect(boards).toHaveCount(open.length);
    expect((await ids(boards)).sort()).toEqual([...open].sort());
    for (const before of games) {
      const after = await readGame(before.id);
      expect(after.status, before.id).toBe(before.status);
      expect(Boolean(after.reviewedAt), before.id).toBe(before.status === 'finished');
      if (before.status !== 'finished') expect(after.version, before.id).toBe(before.version);
    }
  });
});

test('after class: scheduled pairing, time changed by a student, start, play, reload', async ({ browser }) => {
  const academy = await seedAcademy();
  await withSessions(browser, [academy.teacher, academy.a, academy.b], async (t, a, b) => {
    await t.goto(tabUrl(academy, 'games'));
    await button(t, /发布班级对弈表/).click();
    const form = t.locator('form');
    await form.locator('select').nth(0).selectOption(academy.a.uid);
    await form.locator('select').nth(1).selectOption(academy.b.uid);
    await form.getByPlaceholder(/例如：周六/).fill('周六 15:00');
    await button(t, '发布此组对弈').click();
    await expect(t.getByText('已发布对弈：● StudentA vs ○ StudentB。')).toBeVisible();

    await b.goto(tabUrl(academy, 'games'));
    await expect(b.getByText('周六 15:00')).toBeVisible();
    await button(b, /修改时间/).click();
    await b.getByPlaceholder(/例如：周六/).fill('周日 10:30');
    await button(b, '保存').click();
    await expect(t.getByText('周日 10:30')).toBeVisible();

    await a.goto(tabUrl(academy, 'games'));
    await expect(a.getByText('周日 10:30')).toBeVisible();
    await button(a, /开始对弈/).click();
    await a.waitForURL(/\/game\//);
    await b.goto(a.url());
    await playAt(a, 2, 2);
    await expect(b.getByText('第 1 手')).toBeVisible();
    await playAt(b, 6, 6);
    await a.reload();
    await expect(a.getByText('第 2 手')).toBeVisible();
    await playAt(a, 6, 2);
    await expect(b.getByText('第 3 手')).toBeVisible();

    const game = await readGame(a.url().split('/').pop()!);
    expect(game).toMatchObject({ status: 'active', scheduledTime: '周日 10:30', pairedByTeacher: true });
    expect(game.moves).toHaveLength(3);
  });
});

test('after class: open game, two passes, dispute, teacher decides', async ({ browser }) => {
  const academy = await seedAcademy();
  await withSessions(browser, [academy.teacher, academy.a, academy.b], async (t, a, b) => {
    await a.goto(tabUrl(academy, 'games'));
    await button(a, /\+ 发起对弈/).click();
    await a.locator('form button[type="submit"]').click();
    await a.waitForURL(/\/game\//);
    const id = a.url().split('/').pop()!;
    await b.goto(tabUrl(academy, 'games'));
    await button(b, /执白应战/).click();
    await b.waitForURL(/\/game\//);

    await playAt(a, 2, 2);
    await expect(b.getByText('第 1 手')).toBeVisible();
    await playAt(b, 6, 6);
    await expect(a.getByText('第 2 手')).toBeVisible();
    await button(a, /停一手/).click();
    await expect(b.getByText('第 3 手')).toBeVisible();
    await button(b, /停一手/).click();
    await button(b, /有争议，请老师判定/).click();
    await expect(a.getByText(/已呼叫老师判定/)).toBeVisible();

    await t.goto(tabUrl(academy, 'games'));
    await expect(t.getByText('争议待裁定')).toBeVisible();
    await t.goto(roomUrl(academy, id));
    const asked = answerDialog(t, true);
    await button(t, /按死子标记由程序确认终局/).click();
    await asked;
    await expect(a.getByText(/对局结束 ·/)).toBeVisible();
    await expect(b.getByText(/对局结束 ·/)).toBeVisible();
    const game = await expectValidSgf(id);
    expect(game.scoring.disputeRequested).toBe(false);
    expect(game.result).toMatch(/^([BW]\+[\d.]+|Draw)$/);
  });
});

test('unfinished game: keep playing, decline, withdraw, agree; the teacher verdict replaces the automatic one', async ({ browser }) => {
  const academy = await seedAcademy();
  const id = await seedForStudents(academy, 'in-07-active-9x9', { sessionType: 'after_class' });
  await withSessions(browser, [academy.teacher, academy.a, academy.b], async (t, a, b) => {
    await Promise.all([a, b].map((p) => p.goto(roomUrl(academy, id))));

    await button(a, /完成对局/).click();
    await expect(a.getByText('这盘棋还没有真正下完哦！')).toBeVisible();
    await button(a, /继续把棋下完/).click();
    await expect(a.getByText('这盘棋还没有真正下完哦！')).toHaveCount(0);
    expect((await readGame(id)).endRequestedBy).toBeNull();

    const askToEnd = async () => {
      await button(a, /完成对局/).click();
      await button(a, /仍要申请结束/).click();
      await expect(b.getByText(/对手想结束这盘棋/)).toBeVisible();
      await expect(a.getByText(/正在等待对手确认/)).toBeVisible();
    };
    await askToEnd();
    await button(b, '继续下棋').click();
    await expect(a.getByText(/正在等待对手确认/)).toHaveCount(0);
    const spot = { x: 0, y: 0 };
    const taken = new Set((await readGame(id)).moves.map((m: Game) => `${m.x},${m.y}`));
    while (taken.has(`${spot.x},${spot.y}`)) spot.x += 1;
    await playAt(a, spot.x, spot.y);
    await expect(b.getByText('第 25 手')).toBeVisible();

    await askToEnd();
    await button(a, /撤回申请/).click();
    await expect(b.getByText(/对手想结束这盘棋/)).toHaveCount(0);
    await askToEnd();
    await button(b, /确认结束并判胜负/).click();
    await expect(a.getByText(/已终局/)).toBeVisible();

    const ended = await expectValidSgf(id);
    expect(ended).toMatchObject({
      status: 'finished', endedEarlyUnfinished: true, reviewRequested: true, endRequestedBy: null,
    });
    // No engine was reachable: the result comes from the browser's own estimate and says so.
    expect(ended.judgedSummary.source).toBe('local');
    await expect(a.getByText(/按当前局面领先|势均力敌/)).toBeVisible();

    // Regression: students kept seeing the automatic winner after the teacher had decided otherwise.
    const verdict = ended.judgedSummary.winner === 'B' ? 'W' : 'B';
    await t.goto(roomUrl(academy, id));
    const asked = answerDialog(t, true);
    await button(t, verdict === 'B' ? /判黑胜/ : /判白胜/).click();
    await asked;
    for (const page of [a, b]) {
      await expect(page.getByText(`对局结束 · ${verdict}+Adj`)).toBeVisible();
      await expect(page.getByText(/按当前局面领先|势均力敌/)).toHaveCount(0);
    }
    expect((await expectValidSgf(id)).result).toBe(`${verdict}+Adj`);
  });
});

test('a pending game reopened for scoring cannot be resumed into a dead end, and gets a valid result', async ({ browser }) => {
  const academy = await seedAcademy();
  const id = await seedForStudents(academy, 'in-23-early-pending', { sessionType: 'after_class', finishedAt: new Date() });
  await withSessions(browser, [academy.teacher, academy.a], async (t, a) => {
    await Promise.all([t, a].map((p) => p.goto(roomUrl(academy, id))));
    await expect(a.getByText('待老师判胜负').first()).toBeVisible();
    await button(t, /进入数子阶段/).click();
    await expect(a.getByText('点目与胜负判定')).toBeVisible();
    // Regression: "resume" reopened the finished game, and every later move was refused.
    await expect(button(a, /继续下完/)).toHaveCount(0);
    await expect(button(t, /继续下完/)).toHaveCount(0);
    const asked = answerDialog(t, true);
    await button(t, /按死子标记由程序确认终局/).click();
    await asked;
    await expect(a.getByText(/对局结束 ·/)).toBeVisible();
    expect((await expectValidSgf(id)).result).not.toBe('Pending');
  });
});

test('one pass, teacher opens scoring, resume: both players can move and finish', async ({ browser }) => {
  const academy = await seedAcademy();
  const id = await seedForStudents(academy, 'in-25-active-one-pass', { sessionType: 'after_class' });
  await withSessions(browser, [academy.teacher, academy.a, academy.b], async (t, a, b) => {
    await Promise.all([t, a, b].map((p) => p.goto(roomUrl(academy, id))));
    await button(t, /进入数子阶段/).click();
    await button(a, /继续下完/).click();
    // Regression: "Stored game state disagrees with move history", for good.
    await button(b, /停一手/).click();
    await expect(a.getByText('第 32 手')).toBeVisible();
    await expect(a.getByText(/轮到你/).first()).toBeVisible();
    await button(a, /停一手/).click();
    await expect(b.getByText('点目与胜负判定')).toBeVisible();
    // Regression: when both tapped at the same time, one of the two was refused.
    await Promise.all([a, b].map((p) => button(p, /同意结果/).click()));
    await expect(a.getByText(/对局结束 ·/)).toBeVisible();
    await expectValidSgf(id);
  });
});

test('timeout for both colours, resignation, and pass, pass, resume, play, finish', async ({ browser }) => {
  const academy = await seedAcademy();
  const longAgo = new Date(Date.now() - 6 * 3600_000);
  const expired = async (id: string) =>
    seedForStudents(academy, id, {
      sessionType: 'after_class', updatedAt: longAgo, createdAt: longAgo,
      clock: { ...corpusGame(id).clock, lastMoveAtMs: longAgo.getTime() },
    });
  const blackWins = await expired('in-11-active-expired');
  const whiteWins = await expired('after-10-active-expired');
  // The side to move has run out of time: one game for each colour.
  expect([corpusGame(blackWins).toPlay, corpusGame(whiteWins).toPlay].sort()).toEqual(['B', 'W']);
  const resumed = await seedForStudents(academy, 'after-12-active-resumed');

  await withSessions(browser, [academy.a, academy.b], async (a, b) => {
    for (const id of [blackWins, whiteWins]) {
      const winner = corpusGame(id).toPlay === 'B' ? 'W' : 'B';
      const page = winner === 'B' ? a : b;
      await page.goto(roomUrl(academy, id));
      await button(page, /对方超时判胜/).click();
      await expect(page.getByText(`对局结束 · ${winner}+T`)).toBeVisible();
      expect((await expectValidSgf(id)).result).toBe(`${winner}+T`);
    }

    await Promise.all([a, b].map((p) => p.goto(roomUrl(academy, resumed))));
    const turn = (n: number) => ((corpusGame(resumed).toPlay === 'B') === (n % 2 === 0) ? a : b);
    await expect(turn(0).getByText('第 36 手')).toBeVisible();
    await button(turn(0), /停一手/).click();
    await expect(turn(1).getByText('第 37 手')).toBeVisible();
    await button(turn(1), /停一手/).click();
    await button(a, /继续下完/).click();
    await expect(turn(2).getByText(/轮到你/).first()).toBeVisible();
    await button(turn(2), /停一手/).click();
    await expect(turn(3).getByText('第 39 手')).toBeVisible();
    await button(turn(3), /停一手/).click();
    // Regression: this board was shown as B+11.5, and agreeing turned it into W+4.5.
    await expect(a.getByText('点目与胜负判定')).toBeVisible();
    const offered = (await readGame(resumed)).scoring.resultPreview;
    for (const page of [a, b]) await expect(page.getByText(offered, { exact: true })).toBeVisible();
    await button(a, /同意结果/).click();
    await button(b, /同意结果/).click();
    await expect(a.getByText(/对局结束 ·/)).toBeVisible();
    const scored = await expectValidSgf(resumed);
    expect(scored.result).toBe(offered);
    expect(scored.moves.filter((m: Game) => m.type === 'pass')).toHaveLength(6);

    const resign = await seedForStudents(academy, 'after-08-active-no-moves');
    await a.goto(roomUrl(academy, resign));
    const asked = answerDialog(a, true);
    await button(a, /认输/).click();
    await asked;
    await expect(a.getByText('对局结束 · W+R')).toBeVisible();
    await expectValidSgf(resign);
  });
});

test('65 games: first page at most 60, older ones on request, none twice and none lost', async ({ browser }) => {
  const academy = await seedAcademy();
  const games: Game[] = await seedCorpus(academy.classId);
  expect(games).toHaveLength(65);
  // Two games share one time exactly where the live list ends. Regression: the second one was lost.
  const last = games[LIVE_LIMIT - 1];
  const first = games[LIVE_LIMIT];
  await setFsDoc(`games/${first.id}`, { ...first, classId: academy.classId, updatedAt: last.updatedAt });

  const live = (g: Game) => g.status !== 'cancelled' && g.status !== 'finished';
  const inPanel = (g: Game) => g.status === 'finished' || (live(g) && g.sessionType !== 'in_class');
  const expected = games.filter(inPanel).map((g) => g.id);

  await withSessions(browser, [academy.teacher], async (t) => {
    const cards = t.getByTestId('game-card');
    const more = button(t, /展开更多棋谱/);
    const showAll = async () => {
      while (await more.count()) await more.click();
    };
    await t.goto(tabUrl(academy, 'games'));
    await expect(cards.first()).toBeVisible();
    await showAll();
    const firstPage = await ids(cards);
    expect(firstPage.length).toBeLessThanOrEqual(LIVE_LIMIT);
    const missing = expected.filter((id) => !firstPage.includes(id));
    expect(missing.length).toBe(5);

    await button(t, '加载更早棋谱').click();
    await expect(button(t, '加载更早棋谱')).toHaveCount(0);
    await showAll();
    const all = await ids(cards);
    expect(new Set(all).size, 'no game twice').toBe(all.length);
    expect([...all].sort(), 'no game lost').toEqual([...expected].sort());
    const inClassOpen = games.filter((g) => live(g) && g.sessionType === 'in_class');
    expect(all.length + inClassOpen.length + 2, 'panel, class monitor and 2 cancelled').toBe(65);

    // Newest first within each of the two lists (the tied pair may stand either way round).
    const time = new Map(games.map((g) => [g.id, g.updatedAt.getTime()]));
    time.set(first.id, last.updatedAt.getTime());
    const split = all.findIndex((id) => games.find((g) => g.id === id)!.status === 'finished');
    for (const list of [all.slice(0, split), all.slice(split)]) {
      const times = list.map((id) => time.get(id)!);
      expect(times).toEqual([...times].sort((x, y) => y - x));
    }

    // Regression: each new game pushed one out of the live list, and it vanished from the screen.
    for (let i = 1; i <= 3; i += 1) {
      await setFsDoc(`games/new-${i}`, {
        ...corpusGame('after-05-open-9x9'), id: `new-${i}`, classId: academy.classId,
        updatedAt: new Date(NEWEST_UPDATE_MS + i * 60_000),
      });
      await expect(t.locator(`[data-game-id="new-${i}"]`)).toBeVisible();
    }
    await showAll();
    const later = await ids(cards);
    expect([...later].sort()).toEqual([...expected, 'new-1', 'new-2', 'new-3'].sort());
  });
});

test('older games stay reachable when the newest 60 contain no finished one', async ({ browser }) => {
  const academy = await seedAcademy();
  await Promise.all(
    Array.from({ length: 62 }, (_, i) => {
      const source = corpusGame(i < 60 ? 'after-18-cancelled' : 'after-25-short');
      return setFsDoc(`games/filler-${i}`, {
        ...source, id: `filler-${i}`, classId: academy.classId,
        updatedAt: new Date(NEWEST_UPDATE_MS - i * 60_000),
      });
    })
  );
  await withSessions(browser, [academy.teacher], async (t) => {
    await t.goto(tabUrl(academy, 'games'));
    await button(t, '加载更早棋谱').click();
    await expect(t.getByTestId('game-card')).toHaveCount(2);
  });
});

test('old documents without newer fields: shown, scored by the teacher, exported', async ({ browser }) => {
  const academy = await seedAcademy();
  const id = await seedForStudents(academy, 'after-11-active-legacy');
  await seedForStudents(academy, 'after-29-legacy-score');
  const before = await readGame(id);
  for (const field of ['ruleset', 'captureTarget', 'schemaVersion']) expect(before).not.toHaveProperty(field);

  await withSessions(browser, [academy.teacher, academy.a], async (t, a) => {
    await a.goto(tabUrl(academy, 'games'));
    await expect(a.getByTestId('game-card')).toHaveCount(2);
    await a.goto(roomUrl(academy, 'after-29-legacy-score'));
    await expect(a.getByText(`对局结束 · ${corpusGame('after-29-legacy-score').result}`)).toBeVisible();
    await expectValidSgf('after-29-legacy-score');

    await t.goto(roomUrl(academy, id));
    await button(t, /进入数子阶段/).click();
    const asked = answerDialog(t, true);
    await button(t, /按死子标记由程序确认终局/).click();
    await asked;
    await a.goto(roomUrl(academy, id));
    await expect(a.getByText(/对局结束 ·/)).toBeVisible();
    await expectValidSgf(id);
  });
});

test('SGF library: import the 8 smoke games, export both lists as ZIP, step through the hard ones', async ({ browser }) => {
  test.setTimeout(180_000);
  const academy = await seedAcademy();
  const games: Game[] = await seedCorpus(academy.classId);
  const manifest = exportCorpus();
  const batch = manifest.games.filter((g: Game) => g.kiSmokeBatch);
  expect(batch).toHaveLength(8);
  const fileOf = (entry: Game) => path.join(CORPUS_DIR, entry.file);

  await withSessions(browser, [academy.teacher], async (t) => {
    const exportZip = async (count: number) => {
      await button(t, '全选当前').click();
      const download = t.waitForEvent('download');
      await button(t, `批量导出 ZIP（${count} 盘）`).click();
      const entries = readStoredZip(await (await download).path());
      expect(entries).toHaveLength(count);
      expect(new Set(entries.map((e) => e.name)).size).toBe(count);
      return entries;
    };

    // The class's own games, every state that has a record, old documents included.
    await t.goto('/sgf-library');
    const recorded = games.filter(
      (g) => g.status === 'finished' || (g.status !== 'cancelled' && g.moves.length > 0)
    );
    await expect(t.getByRole('checkbox')).toHaveCount(recorded.length);
    for (const entry of await exportZip(recorded.length)) {
      const game = games.find((g) => entry.name.endsWith(`__${g.id}.sgf`))!;
      verifySgf(entry.text, game);
    }

    await button(t, /专业棋谱/).click();
    await button(t, /上传原谱（SGF \/ JSON）/).click();
    await t.locator('input[type="file"][accept*=".sgf"]').setInputFiles(batch.map(fileOf));
    await expect(t.getByText('已成功收录 8 盘原谱到学院原谱库！')).toBeVisible();
    await expect(t.getByRole('checkbox')).toHaveCount(8);
    const exported = await exportZip(8);
    for (const entry of batch) {
      const text = readFileSync(fileOf(entry), 'utf8');
      expect(exported.find((e) => e.name === `${entry.id}.sgf`)?.text, entry.id).toBe(text);
    }
    await expect(t.getByText(/⚠/)).toHaveCount(0);

    await t.goto(`/academy/class/${academy.classId}/review`);
    for (const id of [
      'after-24-pass-resume', 'in-01-capture3-black', 'after-21-handicap4-13x13', 'after-26-long-19x19',
    ]) {
      const entry = batch.find((g: Game) => g.id === id);
      const total = entry.moveCount;
      await t.locator('input[type="file"][accept*=".sgf"]').setInputFiles(fileOf(entry));
      await expect(t.getByText(`第 0 / ${total} 手`)).toBeVisible();
      const started = Date.now();
      for (let move = 1; move <= total; move += 1) {
        await t.keyboard.press('ArrowRight');
        if (move % 20 === 0) await expect(t.getByText(`第 ${move} / ${total} 手`)).toBeVisible();
      }
      await expect(t.getByText(`第 ${total} / ${total} 手`)).toBeVisible();
      console.log(`  ${id}: ${total} moves, ${Math.round((Date.now() - started) / total)} ms each`);
    }
  });
});

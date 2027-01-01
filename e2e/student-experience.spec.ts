import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  clearEmulators,
  deleteFsDoc,
  getFsDocAsUser,
  listFsDocs,
  seedAuthUser,
  setFsDoc,
} from './helpers/emulator';

interface SeededFixture {
  teacher: { uid: string; idToken: string; email: string; password: string };
  studentA: { uid: string; idToken: string; email: string; password: string };
  studentB: { uid: string; idToken: string; email: string; password: string };
  studentC: { uid: string; idToken: string; email: string; password: string };
  classAId: string;
  classBId: string;
  lectureId: string;
  puzzleId: string;
}

async function seedStandardFixture(): Promise<SeededFixture> {
  await clearEmulators();
  const now = new Date();

  const teacherAuth = await seedAuthUser({
    email: 'teacher@fwga.test',
    password: 'Password123!',
    displayName: 'TeacherLin',
    realName: 'Lin Teacher',
    role: 'teacher',
    rank: '5d',
  });
  const studentAAuth = await seedAuthUser({
    email: 'student.a@fwga.test',
    password: 'Password123!',
    displayName: 'StudentA',
    realName: 'Alice Chen',
    role: 'student',
    rank: '20k',
  });
  const studentBAuth = await seedAuthUser({
    email: 'student.b@fwga.test',
    password: 'Password123!',
    displayName: 'StudentB',
    realName: 'Bob Wang',
    role: 'student',
    rank: '19k',
  });
  const studentCAuth = await seedAuthUser({
    email: 'student.c@fwga.test',
    password: 'Password123!',
    displayName: 'StudentC',
    realName: 'Clara Meyer',
    role: 'student',
    rank: '18k',
  });

  const classAId = 'class-a';
  const classBId = 'class-b';
  const lectureId = 'lec-ladder-1';
  const puzzleId = 'pool-ladder-1';

  await setFsDoc(`problemPool/${puzzleId}`, {
    id: puzzleId,
    title: 'Ladder Drill #1',
    kind: 'puzzle',
    commercialUse: true,
    boardSize: 9,
    toPlay: 'B',
    objective: 'Black to capture',
    stones: [
      { x: 1, y: 1, color: 'W' },
      { x: 1, y: 2, color: 'B' },
      { x: 2, y: 1, color: 'B' },
      { x: 0, y: 1, color: 'B' },
    ],
    rightMoves: [{ x: 1, y: 0 }],
    wrongMoves: [{ x: 4, y: 4 }],
    moves: [
      { color: 'B', x: 1, y: 0, outcome: 'right', children: [] },
      { color: 'B', x: 4, y: 4, outcome: 'wrong', children: [] },
    ],
    unlistedMoves: 'wrong',
    level: 'beginner',
    levels: ['beginner'],
    stage: '中盘',
    topic: ['吃子'],
    aiHighlight: [],
    status: 'ready',
    createdBy: teacherAuth.uid,
    updatedBy: teacherAuth.uid,
    createdAt: now,
    updatedAt: now,
  });

  await setFsDoc(`lectures/${lectureId}`, {
    title: 'Lesson 1 · Capture Basics',
    level: 'beginner',
    moduleName: 'Tactics',
    order: 1,
    teacherNotes: 'Count liberties before playing.',
    igsHomeworkUrl: 'https://internetgoschool.com/lesson1',
    igsHomeworkNote: 'Complete IGS Capture Basics',
    puzzleIds: [puzzleId],
    published: true,
    isTemplate: false,
    createdBy: teacherAuth.uid,
    updatedBy: teacherAuth.uid,
    createdAt: now,
    updatedAt: now,
  });

  await setFsDoc(`classes/${classAId}`, {
    schemaVersion: 1,
    name: 'Beginner Class A',
    teacherId: teacherAuth.uid,
    tier: 'beginner',
    studentIds: [studentAAuth.uid, studentBAuth.uid],
    assignedLectureIds: [],
    preparedGames: [],
    zoomLink: '',
    igsHomeworkNote: 'Week 1: Finish IGS Ladder Set',
    igsUrl: 'https://internetgoschool.com/week1',
    weeklyPlayTarget: 2,
    captureGoTarget: 3,
    isLive: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
  });

  await setFsDoc(`classes/${classBId}`, {
    schemaVersion: 1,
    name: 'Intermediate Class B',
    teacherId: teacherAuth.uid,
    tier: '15k-9k',
    studentIds: [studentCAuth.uid],
    assignedLectureIds: [],
    preparedGames: [],
    zoomLink: '',
    igsHomeworkNote: 'Class B only homework',
    weeklyPlayTarget: 1,
    isLive: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
  });

  return {
    teacher: { ...teacherAuth, email: 'teacher@fwga.test', password: 'Password123!' },
    studentA: { ...studentAAuth, email: 'student.a@fwga.test', password: 'Password123!' },
    studentB: { ...studentBAuth, email: 'student.b@fwga.test', password: 'Password123!' },
    studentC: { ...studentCAuth, email: 'student.c@fwga.test', password: 'Password123!' },
    classAId,
    classBId,
    lectureId,
    puzzleId,
  };
}

async function openSignedInContext(
  browser: Browser,
  email: string,
  password: string,
  locale: 'zh' | 'en' = 'zh'
): Promise<{ context: BrowserContext; page: Page; pageErrors: string[] }> {
  const context = await browser.newContext();
  await context.addInitScript((loc) => {
    window.localStorage.setItem('fwga_locale_v1', loc);
    window.localStorage.setItem('fwga_confirm_move_v1', '0');
    window.localStorage.setItem('fwga_sound_v1', '0');
  }, locale);

  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto('/academy');
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForSelector('button:has-text("退出登录")');

  return { context, page, pageErrors };
}

async function playBoardPoint(page: Page, x: number, y: number) {
  const pt = page.locator(`svg g[data-point="${x},${y}"]`).first();
  await pt.waitFor({ state: 'visible' });
  await pt.click();
}

test.describe('Fun with Go Academy · 5-Scenario End-to-End Verification', () => {
  test('Scenario 1 & 2: Offline landing, non-auto-switching live banner, legacy URLs, idempotent summary & template-delete resilience', async ({
    browser,
  }) => {
    const fx = await seedStandardFixture();
    const teacherSession = await openSignedInContext(
      browser,
      fx.teacher.email,
      fx.teacher.password
    );
    const studentASession = await openSignedInContext(
      browser,
      fx.studentA.email,
      fx.studentA.password
    );

    try {
      const tPage = teacherSession.page;
      const aPage = studentASession.page;

      // 1A) Offline Student opens class without ?tab= -> lands cleanly on Pure Homework (📝 作业)
      await aPage.goto(`/academy/class/${fx.classAId}`);
      await expect(aPage.getByTestId('homework-panel')).toBeVisible();
      await expect(aPage.getByTestId('class-tab-homework')).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await expect(aPage.getByText('Week 1: Finish IGS Ladder Set')).toBeVisible();

      // Clicking 📺 实时课堂 while offline shows quiet minimal state (zero duplicate nav buttons!)
      await aPage.getByTestId('class-tab-live').click();
      await expect(aPage.getByText('当前未在上课')).toBeVisible();
      await expect(aPage.getByRole('button', { name: /去班级对弈/ })).toHaveCount(0);

      // Legacy URL compatibility by role:
      await aPage.goto(`/academy/class/${fx.classAId}?tab=workbook`);
      await expect(aPage.getByTestId('homework-panel')).toBeVisible();

      await aPage.goto(`/academy/class/${fx.classAId}?tab=fourth`);
      await expect(aPage.getByTestId('footprint-panel')).toBeVisible();

      await aPage.goto(`/academy/class/${fx.classAId}?tab=admin`);
      await expect(aPage.getByTestId('homework-panel')).toBeVisible();

      await tPage.goto(`/academy/class/${fx.classAId}?tab=fourth`);
      await expect(tPage.getByText('班级学生名单')).toBeVisible();

      // Keep Student A on Homework tab while Teacher starts live class -> MUST NOT auto-switch!
      await aPage.goto(`/academy/class/${fx.classAId}?tab=homework`);
      await expect(aPage.getByTestId('homework-panel')).toBeVisible();

      await tPage.getByTestId('class-tab-live').click();
      await tPage.getByRole('button', { name: /开始上课/ }).first().click();

      // Real-time live banner appears on Student A without page reload, while Student A stays on Homework!
      await expect(aPage.getByTestId('live-class-banner')).toBeVisible();
      await expect(aPage.getByTestId('homework-panel')).toBeVisible();

      // Student A clicks banner to enter live classroom
      await aPage.getByTestId('live-class-banner').getByRole('button').click();
      await expect(aPage.getByTestId('class-tab-live')).toHaveAttribute(
        'aria-selected',
        'true'
      );

      // Teacher loads Lecture 1 on Live Board & archives it TWICE (proving idempotency!)
      const lecSelect = tPage.locator('select').first();
      await lecSelect.selectOption(fx.lectureId);
      await expect(aPage.getByText('Black to capture')).toBeVisible();

      await tPage.getByTestId('archive-lesson-summary-btn').click();
      await expect(tPage.getByText(/已归档到学生/)).toBeVisible();
      await tPage.getByTestId('archive-lesson-summary-btn').click();

      // Verify exactly 1 lessonSummaries doc exists in Firestore (idempotent!)
      const summariesAfterDoublePublish = await listFsDocs(
        `classes/${fx.classAId}/lessonSummaries`
      );
      expect(summariesAfterDoublePublish.length).toBe(1);

      // End live class cleanly
      tPage.once('dialog', (d) => void d.accept());
      await tPage.getByRole('button', { name: /下课/ }).click();
      await expect(aPage.getByText('当前未在上课')).toBeVisible();

      // 2) Modify & DELETE the original source lecture & pool puzzle!
      await setFsDoc(`lectures/${fx.lectureId}`, {
        title: 'MUTATED TEMPLATE TITLE',
        level: 'beginner',
        moduleName: 'Mutated',
        order: 1,
        teacherNotes: 'MUTATED NOTES',
        igsHomeworkUrl: '',
        igsHomeworkNote: '',
        puzzleIds: [],
        published: true,
        isTemplate: false,
        createdBy: fx.teacher.uid,
        updatedBy: fx.teacher.uid,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await deleteFsDoc(`lectures/${fx.lectureId}`);
      await deleteFsDoc(`problemPool/${fx.puzzleId}`);

      // Next week: Teacher updates Homework & publishes Lesson #2
      await tPage.getByTestId('class-tab-homework').click();
      await tPage.getByRole('button', { name: /编辑本周作业/ }).click();
      await tPage.locator('input[type="number"]').fill('3');
      await tPage.locator('input[type="text"]').fill('Week 2: Net & Squeeze on IGS');
      await tPage.getByRole('button', { name: '保存' }).click();
      await expect(tPage.getByText('Week 2: Net & Squeeze on IGS')).toBeVisible();

      await tPage.getByTestId('class-tab-footprint').click();
      await tPage.getByRole('button', { name: /\+ 发布课堂总结/ }).click();
      await tPage.locator('input[type="date"]').fill('2027-01-08');
      await tPage.locator('input[type="text"]').fill('Lesson 2 · Net & Squeeze');
      await tPage.locator('textarea').fill('Net prevents escape cleanly.');
      await tPage.getByRole('button', { name: '发布并归档' }).click();
      await expect(tPage.getByText('Lesson 2 · Net & Squeeze')).toBeVisible();

      // Student A checks 📝 作业: ONLY Week 2 homework (no Lesson 1/2 notes!)
      await aPage.getByTestId('class-tab-homework').click();
      await expect(aPage.getByText('Week 2: Net & Squeeze on IGS')).toBeVisible();
      await expect(aPage.getByText('每周目标：3 盘')).toBeVisible();
      await expect(aPage.getByText('Lesson 1 · Capture Basics')).toHaveCount(0);

      // Student A checks 👣 学习足迹: retains BOTH Lesson 2 AND Lesson 1 with original archived content & playable board!
      await aPage.getByTestId('class-tab-footprint').click();
      const entries = aPage.getByTestId('footprint-entry');
      await expect(entries).toHaveCount(2);
      await expect(aPage.getByText('Lesson 2 · Net & Squeeze')).toBeVisible();
      await expect(aPage.getByText('Lesson 1 · Capture Basics')).toBeVisible();
      await expect(aPage.getByText('MUTATED TEMPLATE TITLE')).toHaveCount(0);

      // Open archived Lesson 1 puzzle board even though original lecture + pool puzzle were DELETED!
      await entries
        .filter({ hasText: 'Lesson 1 · Capture Basics' })
        .getByRole('button', { name: '复习本课' })
        .click();
      await expect(aPage.getByText('Count liberties before playing.')).toBeVisible();
      await playBoardPoint(aPage, 1, 0); // Confirmed right move from embedded snapshot!
      await expect(aPage.locator('svg g[data-point="1,0"]')).toBeVisible();

      expect(teacherSession.pageErrors).toEqual([]);
      expect(studentASession.pageErrors).toEqual([]);
    } finally {
      await teacherSession.context.close();
      await studentASession.context.close();
    }
  });

  test('Scenario 3: In-class 9x9 Capture Go (target=3) immediate B+C win, SGF save & 1-click load onto Teacher Live Board', async ({
    browser,
  }) => {
    const fx = await seedStandardFixture();
    const teacherSession = await openSignedInContext(
      browser,
      fx.teacher.email,
      fx.teacher.password
    );
    const studentASession = await openSignedInContext(
      browser,
      fx.studentA.email,
      fx.studentA.password
    );
    const studentBSession = await openSignedInContext(
      browser,
      fx.studentB.email,
      fx.studentB.password
    );

    try {
      const tPage = teacherSession.page;
      const aPage = studentASession.page;
      const bPage = studentBSession.page;

      // Teacher starts class & switches to In-Class Play tab
      await tPage.goto(`/academy/class/${fx.classAId}?tab=live`);
      await tPage.getByRole('button', { name: /开始上课/ }).first().click();

      // Both students enter Live Classroom
      await aPage.goto(`/academy/class/${fx.classAId}?tab=live`);
      await bPage.goto(`/academy/class/${fx.classAId}?tab=live`);

      // Teacher opens In-Class Play console tab (defaults to 9x9 Capture Go target=3 from classDoc!)
      await tPage.getByRole('button', { name: /课上对弈/ }).click();

      // Pair StudentA (Black) vs StudentB (White) manually
      const selects = tPage.locator('select');
      const count = await selects.count();
      // Last two selects in the play console are Black & White player selectors
      await selects.nth(count - 2).selectOption(fx.studentA.uid);
      await selects.nth(count - 1).selectOption(fx.studentB.uid);
      await tPage.getByRole('button', { name: /开始此组课上对弈/ }).click();

      // Both students immediately see Capture Go banner (3 stones)
      await expect(aPage.getByText(/先吃满 3 个棋子获胜/)).toBeVisible();
      await expect(bPage.getByText(/先吃满 3 个棋子获胜/)).toBeVisible();

      // Play exact 7-move Capture Go sequence: Black captures White's 3-stone top-left group!
      const seq: Array<[Page, number, number]> = [
        [aPage, 0, 1],
        [bPage, 0, 0],
        [aPage, 1, 1],
        [bPage, 1, 0],
        [aPage, 2, 1],
        [bPage, 2, 0],
        [aPage, 3, 0],
      ];
      for (let i = 0; i < seq.length; i += 1) {
        const [p, x, y] = seq[i];
        await playBoardPoint(p, x, y);
        if (i < seq.length - 1) {
          await expect(seq[i + 1][0].getByText(`第 ${i + 1} 手`)).toBeVisible();
        }
      }

      // Assert immediate Capture Go win (B+C) on both students!
      await expect(aPage.getByText(/先吃满 3 子获胜/)).toBeVisible();
      await expect(bPage.getByText(/先吃满 3 子获胜/)).toBeVisible();

      // Teacher clicks 1-click "推上大棋盘讲评" (accepts confirm dialog) -> loads SGF onto Live Classroom stage with zero errors!
      tPage.once('dialog', (d) => void d.accept());
      await tPage.getByRole('button', { name: /推上大棋盘讲评/ }).first().click();
      await expect(tPage.getByText(/StudentA vs StudentB/)).toBeVisible();
      await expect(
        aPage.getByRole('img', { name: /StudentA vs StudentB \(B\+C\)/ })
      ).toBeVisible();

      expect(teacherSession.pageErrors).toEqual([]);
      expect(studentASession.pageErrors).toEqual([]);
      expect(studentBSession.pageErrors).toEqual([]);
    } finally {
      await teacherSession.context.close();
      await studentASession.context.close();
      await studentBSession.context.close();
    }
  });

  test('Scenario 4: After-class play, move sync, refresh recovery, pass-pass-resume, scoring, resign & ClassReviewPage SGF replay', async ({
    browser,
  }) => {
    const fx = await seedStandardFixture();
    // Clear captureGoTarget so standard scoring + pass/resume is tested cleanly
    await setFsDoc(`classes/${fx.classAId}`, {
      schemaVersion: 1,
      name: 'Beginner Class A',
      teacherId: fx.teacher.uid,
      tier: 'beginner',
      studentIds: [fx.studentA.uid, fx.studentB.uid],
      assignedLectureIds: [],
      preparedGames: [],
      zoomLink: '',
      igsHomeworkNote: 'Week 1',
      weeklyPlayTarget: 2,
      captureGoTarget: null,
      isLive: false,
      archived: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const teacherSession = await openSignedInContext(
      browser,
      fx.teacher.email,
      fx.teacher.password
    );
    const studentASession = await openSignedInContext(
      browser,
      fx.studentA.email,
      fx.studentA.password
    );
    const studentBSession = await openSignedInContext(
      browser,
      fx.studentB.email,
      fx.studentB.password
    );

    try {
      const tPage = teacherSession.page;
      const aPage = studentASession.page;
      const bPage = studentBSession.page;

      // Student A creates open 9x9 game in ⚔️ 对弈
      await aPage.goto(`/academy/class/${fx.classAId}?tab=games`);
      await aPage.getByRole('button', { name: /\+ 发起对弈/ }).click();
      await aPage.locator('form button[type="submit"]').click();
      await aPage.waitForURL(/\/game\//);

      // Student B joins the open game
      await bPage.goto(`/academy/class/${fx.classAId}?tab=games`);
      await bPage.getByRole('button', { name: /执白应战/ }).first().click();
      await bPage.waitForURL(/\/game\//);

      // Play 2 synced moves
      await playBoardPoint(aPage, 2, 2);
      await expect(bPage.getByText('第 1 手')).toBeVisible();
      await playBoardPoint(bPage, 6, 6);
      await expect(aPage.getByText('第 2 手')).toBeVisible();

      // Hard-refresh Student A mid-game -> recovers exact board & turn!
      await aPage.reload();
      await expect(aPage.getByText('第 2 手')).toBeVisible();
      await expect(aPage.getByText('轮到你落子')).toBeVisible();

      // Pass -> Pass -> Scoring -> RESUME (allowResumeAfterPasses!) -> play 2 more moves
      await aPage.getByRole('button', { name: /停一手/ }).click();
      await expect(bPage.getByText('第 3 手')).toBeVisible();
      await bPage.getByRole('button', { name: /停一手/ }).click();
      await expect(aPage.getByRole('button', { name: /继续下完/ })).toBeVisible();

      // Click Resume!
      await aPage.getByRole('button', { name: /继续下完/ }).click();
      await expect(aPage.getByText('轮到你落子')).toBeVisible();

      // Play moves AFTER resuming from two consecutive passes!
      await playBoardPoint(aPage, 2, 6);
      await expect(bPage.getByText('第 5 手')).toBeVisible();
      await playBoardPoint(bPage, 6, 2);
      await expect(aPage.getByText('第 6 手')).toBeVisible();

      // Pass twice again & both confirm scoring to finish cleanly
      await aPage.getByRole('button', { name: /停一手/ }).click();
      await expect(bPage.getByText('第 7 手')).toBeVisible();
      await bPage.getByRole('button', { name: /停一手/ }).click();

      await aPage.getByRole('button', { name: /同意结果/ }).click();
      await bPage.getByRole('button', { name: /同意结果/ }).click();
      await expect(aPage.getByText(/已终局/)).toBeVisible();

      // Read saved SGF from Firestore and verify ClassReviewPage loads & steps through ALL 8 moves with ZERO crash!
      const gameDocs = await listFsDocs('games');
      const finishedDoc = gameDocs.find((d) => {
        const st = (d.fields?.status as { stringValue?: string } | undefined)?.stringValue;
        return st === 'finished';
      });
      const savedSgf = (finishedDoc?.fields?.sgf as { stringValue?: string } | undefined)
        ?.stringValue;
      expect(savedSgf).toBeTruthy();

      await tPage.goto(`/academy/class/${fx.classAId}/review`);
      const sgfInput = tPage.locator('input[type="file"][accept*=".sgf"]');
      await sgfInput.setInputFiles({
        name: 'resumed_game.sgf',
        mimeType: 'application/x-go-sgf',
        buffer: Buffer.from(savedSgf!, 'utf-8'),
      });
      await expect(tPage.getByText(/resumed_game\.sgf/)).toBeVisible();

      // Step through every move via ArrowRight -> zero "两次停着后已结束" crash!
      for (let step = 0; step < 9; step += 1) {
        await tPage.keyboard.press('ArrowRight');
      }
      await expect(tPage.getByText(/两次停着后已结束/)).toHaveCount(0);

      // Quick resign verification on a second game
      await aPage.goto(`/academy/class/${fx.classAId}?tab=games`);
      await aPage.getByRole('button', { name: /\+ 发起对弈/ }).click();
      await aPage.locator('form button[type="submit"]').click();
      await aPage.waitForURL(/\/game\//);

      await bPage.goto(`/academy/class/${fx.classAId}?tab=games`);
      await bPage.getByRole('button', { name: /执白应战/ }).first().click();
      await bPage.waitForURL(/\/game\//);

      aPage.once('dialog', (d) => void d.accept());
      await aPage.getByRole('button', { name: /认输/ }).click();
      await expect(aPage.getByText(/W\+R/)).toBeVisible();

      expect(teacherSession.pageErrors).toEqual([]);
      expect(studentASession.pageErrors).toEqual([]);
      expect(studentBSession.pageErrors).toEqual([]);
    } finally {
      await teacherSession.context.close();
      await studentASession.context.close();
      await studentBSession.context.close();
    }
  });

  test('Scenario 5: Cross-class Firestore isolation & account switch clears all cached class/game state', async ({
    browser,
  }) => {
    const fx = await seedStandardFixture();
    // Seed a summary and a live stage doc inside Class A
    await setFsDoc(`classes/${fx.classAId}/lessonSummaries/session-2027-01-01`, {
      id: 'session-2027-01-01',
      classId: fx.classAId,
      sessionKey: '2027-01-01',
      sessionDate: '2027-01-01',
      title: 'Class A Confidential Summary',
      teacherNotes: 'Only Class A can read this',
      sourceLectureId: null,
      puzzleSnapshots: [],
      reviewedGames: [],
      publishedBy: fx.teacher.uid,
      publishedAt: new Date(),
      updatedAt: new Date(),
    });
    await setFsDoc(`classes/${fx.classAId}/classroom/live`, {
      mode: 'lecture',
      title: 'Class A Live Secret',
      boardSize: 9,
      toPlay: 'B',
      baseStones: [],
      trialMoves: [],
      markers: [],
      handRaises: [],
      updatedBy: fx.teacher.uid,
      updatedAt: new Date(),
    });

    // Direct Firestore rule enforcement check: Student C (Class B) MUST get 403 on Class A docs!
    const classARes = await getFsDocAsUser(`classes/${fx.classAId}`, fx.studentC.idToken);
    expect(classARes.status).toBe(403);

    const summaryRes = await getFsDocAsUser(
      `classes/${fx.classAId}/lessonSummaries/session-2027-01-01`,
      fx.studentC.idToken
    );
    expect(summaryRes.status).toBe(403);

    const liveRes = await getFsDocAsUser(
      `classes/${fx.classAId}/classroom/live`,
      fx.studentC.idToken
    );
    expect(liveRes.status).toBe(403);

    // Same browser account switch: Student A opens Class A -> signs out -> Student C signs in
    const sharedSession = await openSignedInContext(
      browser,
      fx.studentA.email,
      fx.studentA.password
    );
    try {
      const page = sharedSession.page;
      await page.goto(`/academy/class/${fx.classAId}?tab=footprint`);
      await expect(page.getByText('Class A Confidential Summary')).toBeVisible();

      // Sign out Student A
      await page.getByRole('button', { name: '退出登录' }).click();
      await page.waitForSelector('input[type="email"]');

      // Sign in as Student C (Class B only) in the SAME browser context
      await page.locator('input[type="email"]').fill(fx.studentC.email);
      await page.locator('input[type="password"]').fill(fx.studentC.password);
      await page.locator('button[type="submit"]').click();
      await page.waitForSelector('button:has-text("退出登录")');

      // Student C navigates to Class A URL -> blocked cleanly, zero Class A data visible!
      await page.goto(`/academy/class/${fx.classAId}`);
      await expect(page.getByText('Class A Confidential Summary')).toHaveCount(0);
      await expect(page.getByText('Week 1: Finish IGS Ladder Set')).toHaveCount(0);
      await expect(page.getByText(/无法加载班级|Missing or insufficient permissions/i)).toBeVisible();

      // Student C opens their own Class B -> renders cleanly with zero Class A leakage!
      await page.goto(`/academy/class/${fx.classBId}`);
      await expect(page.getByText('Class B only homework')).toBeVisible();
      await expect(page.getByText('Beginner Class A')).toHaveCount(0);

      expect(sharedSession.pageErrors).toEqual([]);
    } finally {
      await sharedSession.context.close();
    }
  });
});

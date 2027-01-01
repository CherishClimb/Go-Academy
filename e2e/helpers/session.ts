import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { clearEmulators, seedAuthUser, setFsDoc } from './emulator';

const PASSWORD = 'Password123!';

export interface TestPerson {
  uid: string;
  name: string;
  email: string;
  idToken: string;
}

export interface Academy {
  teacher: TestPerson;
  a: TestPerson;
  b: TestPerson;
  classId: string;
}

/** Empty emulator, one teacher, two students, one class. */
export async function seedAcademy(classFields: Record<string, unknown> = {}): Promise<Academy> {
  await clearEmulators();
  const person = async (name: string, role: 'teacher' | 'student', rank: string) => {
    const email = `${name.toLowerCase()}@fwga.test`;
    const { uid, idToken } = await seedAuthUser({
      email, password: PASSWORD, displayName: name, realName: `${name} Test`, role, rank,
    });
    return { uid, name, email, idToken };
  };
  const [teacher, a, b] = await Promise.all([
    person('TeacherLin', 'teacher', '5d'),
    person('StudentA', 'student', '20k'),
    person('StudentB', 'student', '19k'),
  ]);
  const classId = 'class-a';
  const now = new Date();
  await setFsDoc(`classes/${classId}`, {
    schemaVersion: 1,
    name: 'Beginner Class A',
    teacherId: teacher.uid,
    tier: 'beginner',
    studentIds: [a.uid, b.uid],
    assignedLectureIds: [],
    preparedGames: [],
    zoomLink: '',
    igsHomeworkNote: 'Week 1',
    weeklyPlayTarget: 2,
    captureGoTarget: null,
    isLive: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
    ...classFields,
  });
  return { teacher, a, b, classId };
}

export interface Session {
  context: BrowserContext;
  page: Page;
  /** Uncaught page errors, and requests that tried to leave this computer. */
  problems: string[];
}

/** Signed-in browser window. Nothing but this computer can be reached from it. */
export async function signIn(browser: Browser, person: TestPerson): Promise<Session> {
  const context = await browser.newContext({ acceptDownloads: true });
  const problems: string[] = [];
  await context.route(
    (url) => url.protocol.startsWith('http') && !['127.0.0.1', 'localhost'].includes(url.hostname),
    (route) => {
      const { hostname, pathname } = new URL(route.request().url());
      // Fonts, and the picture the Firebase SDK loads to find out whether the computer is online.
      const harmless = hostname.startsWith('fonts.') || pathname === '/images/cleardot.gif';
      if (!harmless) problems.push(`request to ${hostname}${pathname}`);
      return route.abort();
    }
  );
  await context.addInitScript(() => {
    window.localStorage.setItem('fwga_locale_v1', 'zh');
    window.localStorage.setItem('fwga_confirm_move_v1', '0');
    window.localStorage.setItem('fwga_sound_v1', '0');
  });
  const page = await context.newPage();
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  await page.goto('/academy');
  await page.locator('input[type="email"]').fill(person.email);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForSelector('button:has-text("退出登录")');
  return { context, page, problems };
}

/** Opens windows for everyone, runs `body`, checks that no page failed, and closes them. */
export async function withSessions(
  browser: Browser,
  people: TestPerson[],
  body: (...pages: Page[]) => Promise<void>
): Promise<void> {
  const sessions = await Promise.all(people.map((p) => signIn(browser, p)));
  try {
    await body(...sessions.map((s) => s.page));
    for (const [i, s] of sessions.entries()) expect(s.problems, people[i].name).toEqual([]);
  } finally {
    await Promise.all(sessions.map((s) => s.context.close()));
  }
}

export async function playAt(page: Page, x: number, y: number): Promise<void> {
  const point = page.locator(`svg g[data-point="${x},${y}"]`).first();
  await point.waitFor({ state: 'visible' });
  await point.click();
}

/** Accepts or dismisses the next confirm dialog and returns its text. */
export function answerDialog(page: Page, accept: boolean): Promise<string> {
  return new Promise((resolve) => {
    page.once('dialog', (dialog) => {
      const text = dialog.message();
      void (accept ? dialog.accept() : dialog.dismiss()).then(() => resolve(text));
    });
  });
}

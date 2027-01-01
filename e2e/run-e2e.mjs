/**
 * Orchestrates Vite dev server (pointed at local Firebase Emulators) + Playwright E2E tests.
 * Designed to run inside `firebase emulators:exec --only auth,firestore --project demo-fwga "node e2e/run-e2e.mjs"`.
 */
import { spawn, spawnSync } from 'node:child_process';

const PORT = process.env.E2E_PORT || '4173';
const BASE_URL = `http://127.0.0.1:${PORT}`;

const AUTH_PORT = process.env.E2E_AUTH_PORT || '9099';
const FIRESTORE_PORT = process.env.E2E_FIRESTORE_PORT || '8080';

const env = {
  ...process.env,
  // `.env.local` holds the production Cloud Run addresses. Empty values here win over that file,
  // so a test run can never reach (or pay for) the real engines.
  VITE_ANALYSIS_API_URL: '',
  VITE_SCORE_API_URL: '',
  VITE_USE_FIREBASE_EMULATOR: 'true',
  VITE_FIREBASE_PROJECT_ID: process.env.VITE_FIREBASE_PROJECT_ID || 'demo-fwga',
  VITE_FIREBASE_API_KEY: 'demo-fwga-api-key',
  VITE_FIREBASE_AUTH_DOMAIN: 'demo-fwga.firebaseapp.com',
  VITE_FIREBASE_APP_ID: '1:000000000000:web:demo',
  VITE_FIREBASE_AUTH_EMULATOR_URL: `http://127.0.0.1:${AUTH_PORT}`,
  VITE_FIREBASE_FIRESTORE_EMULATOR_HOST: '127.0.0.1',
  VITE_FIREBASE_FIRESTORE_EMULATOR_PORT: FIRESTORE_PORT,
  E2E_BASE_URL: BASE_URL,
};

async function waitForUrl(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const isWin = process.platform === 'win32';
const npxCmd = isWin ? 'npx.cmd' : 'npx';

const vite = spawn(
  npxCmd,
  ['vite', '--host', '127.0.0.1', '--port', PORT, '--strictPort'],
  { env, stdio: 'pipe', shell: isWin }
);

vite.stderr.on('data', (d) => process.stderr.write(d));

let exitCode = 1;
try {
  await waitForUrl(BASE_URL);
  const pw = spawn(npxCmd, ['playwright', 'test', ...process.argv.slice(2)], {
    env,
    stdio: 'inherit',
    shell: isWin,
  });
  exitCode = await new Promise((resolve) => {
    pw.on('exit', (code) => resolve(code ?? 1));
  });
} finally {
  if (isWin && vite.pid) {
    // Wait for it: otherwise this process ends first and the web server stays.
    spawnSync('taskkill', ['/pid', String(vite.pid), '/f', '/t'], { stdio: 'ignore' });
  } else {
    vite.kill('SIGTERM');
  }
}

process.exit(exitCode);

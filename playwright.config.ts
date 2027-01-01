import { defineConfig } from '@playwright/test';

const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:4173';

export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  expect: {
    timeout: 15_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    channel: process.env.E2E_BROWSER_CHANNEL || 'chrome',
    headless: true,
    viewport: { width: 1280, height: 860 },
    actionTimeout: 15_000,
    trace: 'off',
  },
});

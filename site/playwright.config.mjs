import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './test',
  testMatch: ['browser.spec.mjs', 'page.spec.mjs', 'offline.spec.mjs'],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 300_000,
  globalTimeout: 20 * 60_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  outputDir: './test-results',
  use: {
    baseURL: 'http://127.0.0.1:4175',
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // The suite tests the page and engine; the worker gets its own spec (offline.spec.mjs),
    // which allows it. Blocked here, the page must behave exactly as it does without one.
    serviceWorkers: 'block',
  },
  webServer: {
    command: 'node test/serve.mjs',
    url: 'http://127.0.0.1:4175/check',
    timeout: 10_000,
    reuseExistingServer: false,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    // The same engines on a phone: only the tests that tap or measure a narrow layout.
    { name: 'chromium-mobile', grep: /@mobile/, use: { ...devices['Pixel 7'] } },
    { name: 'webkit-mobile', grep: /@mobile/, use: { ...devices['iPhone 13'] } },
  ],
});

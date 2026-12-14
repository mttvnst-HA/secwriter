import { defineConfig } from '@playwright/test';

// E2E_BUILD=production serves a real production build (`vite build` +
// `vite preview`) instead of the Vite dev server: bundled chunks and no
// React.StrictMode effect double-invoke (testing rule #12). VITE_E2E=1
// keeps the window test seams in that build (src/lib/test-seams.js).
// E2E_PORT moves the app off 5173 when another checkout's dev server holds
// it — reuseExistingServer would otherwise silently test that checkout.
// The collab server's CORS allowlist admits 5173, 4173 and 8080 only.
const PROD_BUILD = process.env.E2E_BUILD === 'production';
const APP_PORT = Number(process.env.E2E_PORT || 5173);

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30000,
  retries: process.env.CI ? 1 : 0,
  fullyParallel: true,
  workers: process.env.CI ? 4 : undefined,
  globalSetup: './tests/e2e/global-setup.js',
  use: {
    baseURL: `http://localhost:${APP_PORT}`,
    headless: true,
    viewport: { width: 1280, height: 800 },
    // Diagnostics for CI-only failures. `on-first-retry` keeps the happy
    // path free of trace overhead (retries is 1 on CI, 0 locally, so the
    // trace only ever records on a CI retry). ci.yml uploads test-results/
    // and playwright-report/ as a job artifact on every non-cancelled run,
    // so a flake that passed on retry still leaves its trace.
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  // `list` keeps the console output CI already relies on; `html` writes
  // playwright-report/ (gitignored) for the failure artifact. `open: never`
  // stops a local run from launching a browser tab on failure.
  reporter: process.env.CI
    ? [['list'], ['html', { open: 'never' }]]
    : 'list',
  webServer: [
    {
      command: PROD_BUILD
        ? `npm run build && npm run preview -- --port ${APP_PORT} --strictPort`
        : `npm run dev -- --port ${APP_PORT} --strictPort`,
      port: APP_PORT,
      // Never reuse for the production build: a stale preview would serve
      // an old dist/.
      reuseExistingServer: !PROD_BUILD,
      timeout: PROD_BUILD ? 120000 : 15000,
      env: PROD_BUILD ? { VITE_E2E: '1' } : {},
    },
    {
      command: 'node server/collab-server.cjs',
      port: 1234,
      reuseExistingServer: true,
      timeout: 10000,
      env: {
        SIM_RATE_LIMIT_HTTP_WRITE_PER_MIN: '10000',
        SIM_RATE_LIMIT_HTTP_READ_PER_MIN: '10000',
        SIM_RATE_LIMIT_WS_PER_MIN: '10000',
        SIM_WS_MAX_SOCKETS_PER_IP: '10000',
        SIM_LOCAL_STORAGE_DIR: 'server/collab-db-e2e',
      },
    },
  ],
  projects: [
    {
      name: 'chromium',
      use: { browserName: 'chromium' },
    },
  ],
});

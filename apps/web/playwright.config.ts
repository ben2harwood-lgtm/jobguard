import { defineConfig, devices } from "@playwright/test";
import { E2E_RUNTIME_URL, E2E_AUTH_CODE_SECRET, E2E_WORKER_URL } from "./e2e/global-setup";

const shutdownToken = "sbox-e2e-local-pool-drain";

export default defineConfig({
  testDir: "./e2e", globalSetup: "./e2e/global-setup.ts", fullyParallel: true, retries: 0, expect: { timeout: 10_000 },
  // Hosted runners are slow: the M4-5-S, real-fc and similar journey tests take 20 to 35 s, so Playwright's 30 s default timed them out (main and v2/main, 4 Dec 2026).
  timeout: 120_000,
  ...(process.env.CI ? { workers: 1, reporter: [["list"], ["html", { open: "never" }]] } : {}),
  use: { baseURL: "http://127.0.0.1:3000", trace: "retain-on-failure" },
  webServer: {
    // CI verifies the actual production build, not a separately compiled development server.
    // Next closes an idle connection after five seconds by default, which can cut off a test that reuses it at that moment.
    command: `JOBGUARD_ENV=synthetic_demo IDENTITY_DATABASE_URL=postgresql://jobguard_identity:sbox-e2e-identity@127.0.0.1:55432/jobguard_synthetic_demo AUTH_ALLOWED_ORIGIN=http://127.0.0.1:3000 JOBGUARD_E2E_SHUTDOWN_TOKEN=${shutdownToken} DATABASE_URL=${E2E_RUNTIME_URL} ${process.env.CI ? "pnpm exec next start --hostname 127.0.0.1 --port 3000 --keepAliveTimeout 120000" : "pnpm dev"}`,
    env: { WORKER_DATABASE_URL: E2E_WORKER_URL, AUTH_CODE_SECRET: E2E_AUTH_CODE_SECRET, JOBGUARD_ALLOWED_ORIGINS: "http://127.0.0.1:3000" },
    url: "http://127.0.0.1:3000", reuseExistingServer: !process.env.CI, timeout: 120_000,
  },
  projects: [
    { name: "mobile-360", use: { ...devices["Desktop Chrome"], viewport: { width: 360, height: 800 } } },
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
  ],
});

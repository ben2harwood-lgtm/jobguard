import { defineConfig, devices } from "@playwright/test";

// Fixture-only server, using a separate port from the other V2 mock-ups.
const port = 3117;
const baseURL = `http://127.0.0.1:${port}`;
const externalOrigin = process.env.V2_TEST_ORIGIN;
if (externalOrigin && new URL(externalOrigin).protocol !== "https:") throw new Error("Phone proof requires an HTTPS V2_TEST_ORIGIN");
const executablePath = process.env.V2_TEST_CHROMIUM ?? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "v2-mock-price-book.spec.ts",
  workers: 1,
  use: {
    baseURL: externalOrigin ?? baseURL,
    locale: "en-GB",
    timezoneId: "Europe/London",
    ignoreHTTPSErrors: Boolean(externalOrigin),
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  ...(!externalOrigin ? { webServer: {
    command: `next dev --hostname 127.0.0.1 --port ${port}`,
    env: { JOBGUARD_ENV: "synthetic_demo", NEXT_TELEMETRY_DISABLED: "1" },
    port,
    reuseExistingServer: false,
    timeout: 120_000,
  } } : {}),
  projects: [
    { name: "mobile-360", use: { ...devices["Desktop Chrome"], viewport: { width: 360, height: 800 } } },
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
  ],
});

import assert from "node:assert/strict";
import test from "node:test";

// V2-K2A: a calendar link's path carries its bearer token, so Next's request log must skip it.
test("V2-K2A: request logging never prints a calendar link", async () => {
  const { default: config } = await import("../apps/web/next.config.mjs");
  const ignore = config.logging?.incomingRequests?.ignore ?? [];
  const hidden = path => ignore.some(pattern => pattern.test(path));
  assert.ok(hidden(`/api/v2/calendar/${"A".repeat(43)}.ics`));
  assert.ok(hidden("/api/v2/calendar/anything"));
  assert.ok(!hidden("/api/jobs/job-1/calendar-feeds"), "the builder's own list stays logged");
  assert.ok(!hidden("/api/v2-backend/jobs"), "other V2 paths stay logged");
});

import { readdirSync } from "node:fs";
import { ignoreLoggingIncomingRequests } from "next/dist/server/dev/log-requests.js";
import { normalizeAppPath } from "next/dist/shared/lib/router/utils/app-paths.js";
import {
  extractInterceptionRouteInformation, isInterceptionRouteAppPath,
} from "next/dist/shared/lib/router/utils/interception-routes.js";
import { expect, it } from "vitest";
import config from "../next.config.mjs";

const bearerSamples = new Map([["[token]", "sample-link"], ["[file]", "sample-link.ics"]]);
const ordinarySegments = new Set([
  "[action]", "[operation]", // Operation selectors, not credentials.
  "[artifactId]", "[batchId]", "[caseId]", "[clientId]", "[connectionId]", "[decisionId]",
  "[extraId]", "[followUpId]", "[id]", "[invoiceId]", "[jobId]", "[messageId]", "[packId]",
  "[photoId]", "[promptId]", "[requestId]", "[runId]", "[snagId]", "[sourceId]",
  "[statementId]", "[visitId]", "[workOrderId]", "[workerId]",
]);
const bearerRoutes = ["api/v2/calendar/[file]", "handover/[token]", "reply/[token]"];

it("classifies every dynamic segment and lists every bearer page and API handler", () => {
  const routes = [];
  for (const file of readdirSync(new URL("../app/", import.meta.url), { recursive: true })) {
    if (!/\/(page|route)\.[jt]sx?$/u.test(file)) continue;
    const route = file.slice(0, file.lastIndexOf("/"));
    const segments = route.split("/").filter(segment => segment.includes("["));
    for (const segment of segments) {
      expect(bearerSamples.has(segment) || ordinarySegments.has(segment),
        `Classify ${segment} in ${file} as a bearer credential or ordinary parameter`).toBe(true);
    }
    if (segments.some(segment => bearerSamples.has(segment))) routes.push(route);
  }
  expect(routes.sort()).toEqual(bearerRoutes);
});

const ignored = url => ignoreLoggingIncomingRequests({ url }, config.logging);
function samplePath(route) {
  const path = normalizeAppPath(`/${route}/page`);
  const target = isInterceptionRouteAppPath(path) ? extractInterceptionRouteInformation(path).interceptedRoute : path;
  return target.split("/").map(segment => bearerSamples.get(segment) ?? segment).join("/");
}

it.each(["(public)/handover/[token]", "@slot/(.)handover/[token]", "jobs/@slot/(..)handover/[token]"])(
  "checks the public URL for %s", route => {
    const path = samplePath(route);
    expect(path).toBe("/handover/sample-link");
    expect(ignored(path)).toBe(true);
  },
);

it.each(bearerRoutes.map(samplePath))("keeps %s out of Next request logs", path => {
  expect(ignored(path)).toBe(true);
  expect(ignored(path + "?_rsc=example")).toBe(true);
});

it.each(["/jobs/example/handover", "/reply-history/example", "/api/v2/calendar-settings/example"])(
  "keeps ordinary request logging for %s", path => expect(ignored(path)).toBe(false),
);

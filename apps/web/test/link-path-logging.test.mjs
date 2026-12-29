import { readdirSync } from "node:fs";
import { ignoreLoggingIncomingRequests } from "next/dist/server/dev/log-requests.js";
import { expect, it } from "vitest";
import config from "../next.config.mjs";

const tokenRoutes = ["handover/[token]", "reply/[token]"];

it("lists every token page and API handler, including nested routes", () => {
  const routes = readdirSync(new URL("../app/", import.meta.url), { recursive: true })
    .filter(file => file.includes("[token]/") && /\/(page|route)\.[jt]sx?$/u.test(file))
    .map(file => file.slice(0, file.lastIndexOf("/")));
  expect(routes.sort()).toEqual(tokenRoutes);
});

const ignored = url => ignoreLoggingIncomingRequests({ url }, config.logging);
const paths = tokenRoutes.map(route => "/" + route.replace("[token]", "sample-link"));
paths.push("/api/v2/calendar/sample-link.ics");

it.each(paths)("keeps %s out of Next request logs", path => {
  expect(ignored(path)).toBe(true);
  expect(ignored(path + "?_rsc=example")).toBe(true);
});

it.each(["/jobs/example/handover", "/reply-history/example", "/api/v2/calendar-settings/example"])(
  "keeps ordinary request logging for %s", path => expect(ignored(path)).toBe(false),
);

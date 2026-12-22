import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FRIDAY_LOAD_FAILED, FRIDAY_OUTCOME_UNKNOWN, FRIDAY_SIGNED_OUT, FridayLoadProblem, fridayLoadProblem, readFridayUpdate } from "./screen";

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());
const url = "/api/jobs/11111111-1111-4111-8111-111111111111/friday-update";

it("a failed read says what happened in plain words, and only a signed-out page mentions signing in", async () => {
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  for (const status of [500, 503, 404, 409, 403]) {
    fetch.mockResolvedValueOnce(new Response('{"code":"INTERNAL"}', { status }));
    expect(await readFridayUpdate(url, "2026-12-21")).toEqual({ problem: FRIDAY_LOAD_FAILED });
  }
  fetch.mockResolvedValueOnce(new Response("{}", { status: 401 }));
  expect(await readFridayUpdate(url, "2026-12-21")).toEqual({ problem: FRIDAY_SIGNED_OUT });
  fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  expect(await readFridayUpdate(url, "2026-12-21")).toEqual({ problem: FRIDAY_LOAD_FAILED });
  fetch.mockResolvedValueOnce(new Response("<html>", { status: 200 }));
  expect(await readFridayUpdate(url, "2026-12-21")).toEqual({ problem: FRIDAY_LOAD_FAILED });
  for (const text of [FRIDAY_LOAD_FAILED, FRIDAY_SIGNED_OUT, FRIDAY_OUTCOME_UNKNOWN]) expect(text).not.toMatch(/INTERNAL|practice workspace|could not/u);
  expect(fridayLoadProblem(500)).not.toMatch(/sign/iu);
});

it("a good read passes the update through", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ snapshot: null, weekLabel: "Monday 21 December 2026", csrfToken: "t" }), { status: 200 })));
  expect(await readFridayUpdate(url, "2026-12-21")).toEqual({ read: { snapshot: null, message: "", weekLabel: "Monday 21 December 2026", csrfToken: "t" } });
});

it("in place of the update: Try again for a fault, Sign in when signed out, and never Not sent, Prepare or Send", () => {
  const failed = renderToStaticMarkup(<FridayLoadProblem problem={FRIDAY_LOAD_FAILED} busy={false} retry={() => undefined}/>);
  expect(failed).toContain("Try again"); expect(failed).toContain('role="alert"');
  const out = renderToStaticMarkup(<FridayLoadProblem problem={FRIDAY_SIGNED_OUT} busy={false} retry={() => undefined}/>);
  expect(out).toContain('href="/sign-in"'); expect(out).not.toContain("Try again");
  for (const html of [failed, out]) expect(html).not.toMatch(/Not sent|Prepare|Send/u);
});

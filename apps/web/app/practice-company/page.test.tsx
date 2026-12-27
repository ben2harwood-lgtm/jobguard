import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ cookies: {} as Record<string, string>, linked: vi.fn(), practice: vi.fn(), pair: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({
  get: (name: string) => state.cookies[name] === undefined ? undefined : { value: state.cookies[name] },
}) }));
vi.mock("@jobguard/db", () => ({ authenticatePracticeSession: state.practice }));
vi.mock("../lib/synthetic-server", () => ({ syntheticPool: () => ({}) }));
vi.mock("../lib/linked-practice-entry", () => ({ authenticateLinkedPractice: state.linked, enforcePracticePair: state.pair, pairingCookie: "jg_practice_pair" }));
vi.mock("../lib/contracts", () => ({ practiceFirmName: (name?: string) => name ?? "Builder's practice firm" }));
vi.mock("../ui/jobguard-app", () => ({ JobGuardApp: (props: { blankPractice?: boolean; linkedPractice?: boolean }) =>
  <p>{props.linkedPractice ? "linked firm app" : "blank firm app"}</p> }));
vi.mock("../sign-in/sign-in", () => ({ IdentitySignIn: () => <p>identity sign-in</p> }));
import PracticeCompanyPage from "./page";

const render = async () => renderToStaticMarkup(await PracticeCompanyPage({ searchParams: Promise.resolve({}) }));

beforeEach(() => { vi.stubGlobal("React", React); state.cookies = {}; state.linked.mockResolvedValue({ session: { memberships: [{ name: "Fictional Oak" }] } }); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("V2: a browser with no sign-in or practice cookie (after Sign out) is told it is signed out and offered sign-in", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  const html = await render();
  expect(html).toContain("You&#x27;re signed out. Sign in to open your jobs.");
  expect(html).toContain("identity sign-in");
  expect(html).not.toContain("firm app");
  expect(state.practice).not.toHaveBeenCalled();
  expect(state.linked).not.toHaveBeenCalled();
});

it.each([{ jobguard_session: "s" }, { jg_practice_pair: "p" }])("V2: a sign-in or pairing cookie still goes through linked practice: %j", async cookies => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  state.cookies = cookies;
  const html = await render();
  expect(html).toContain("linked firm app");
  expect(html).not.toContain("signed out");
  expect(state.linked).toHaveBeenCalledOnce();
});

it("V2: a practice cookie on its own is still checked, not treated as signed out", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  state.cookies = { jg_session: "t" };
  const html = await render();
  expect(state.practice).toHaveBeenCalledOnce();
  expect(html).not.toContain("signed out");
});

it("outside V2 the anonymous blank practice firm is unchanged", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "");
  const html = await render();
  expect(html).toContain("blank firm app");
  expect(html).not.toContain("signed out");
});

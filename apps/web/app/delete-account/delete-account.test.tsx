import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeleteAccount, forgetOnThisDevice } from "./delete-account";

const state = vi.hoisted(() => ({ values: [] as unknown[] }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [state.values.length ? state.values.shift() : initial, () => undefined],
  useRef: (current: unknown) => ({ current }), useEffect: () => undefined,
}));
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());
// Order of the page's own state: stage, session, email, code, fixture code, typed word, busy, error.
const firm = { principal: { id: "anna" }, csrfToken: "x", memberships: [{ tenantId: "firm-a", name: "First Builders" }] };
const show = (stage: string, typed = "") => { state.values = [stage, stage === "confirm" ? firm : null, "anna@first.example", "", "", typed, false, ""]; return renderToStaticMarkup(<DeleteAccount/>); };
const button = (html: string) => /<button[^>]*>Delete my account<\/button>/u.exec(html)![0];

it("says what goes, what stays and for how long before anyone signs in", () => {
  const html = show("email");
  for (const words of ["email address is removed", "signed out on every device", "the firm closes", "90 days later", "after 35 days", "even if you&#x27;re signed in", "up to 30 days", "can&#x27;t be undone", "hello@completeworkshq.co.uk"]) expect(html).toContain(words);
  expect(html).not.toContain("Type DELETE");
});
it("starts with a code, and says whose account it is before the last step", () => {
  state.values = [];
  expect(renderToStaticMarkup(<DeleteAccount/>)).toContain("Send me a code");
  const html = show("confirm");
  expect(html).toContain("anna@first.example");
  expect(html).toContain("First Builders");
});
it("clears certificate drafts only for someone already signed in here, and never touches anything else", () => {
  const memory = (entries: Record<string, string>) => {
    const map = new Map(Object.entries(entries));
    return { map, get length() { return map.size; }, key: (i: number) => [...map.keys()][i] ?? null, getItem: (k: string) => map.get(k) ?? null, removeItem: (k: string) => { map.delete(k); } };
  };
  const entries = { "jobguard-designed-workspace": "firm-a", "jobguard:v2-certificates:job:t": "{}", "cw22.guide.v2:jobs": "{}", "other": "mentions firm-a and firm-b" };
  const shared = memory(entries), own = memory(entries);
  forgetOnThisDevice(false, () => shared as unknown as Storage);
  expect([...shared.map.keys()]).toEqual(Object.keys(entries));
  forgetOnThisDevice(true, () => own as unknown as Storage);
  expect([...own.map.keys()]).toEqual(["jobguard-designed-workspace", "cw22.guide.v2:jobs", "other"]);
  expect(() => forgetOnThisDevice(true, () => { throw new Error("blocked"); })).not.toThrow();
});
it("keeps the button off until DELETE is typed", () => {
  expect(button(show("confirm"))).toContain("disabled");
  expect(button(show("confirm", "delet"))).toContain("disabled");
  expect(button(show("confirm", "delete"))).not.toContain("disabled");
});
it("confirms at the end and offers nothing more to delete", () => {
  const html = show("done");
  expect(html).toContain("Your account is deleted");
  expect(html).not.toContain("<form");
});

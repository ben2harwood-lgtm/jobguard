import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeleteAccount } from "./delete-account";

const state = vi.hoisted(() => ({ values: [] as unknown[] }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [state.values.length ? state.values.shift() : initial, () => undefined],
  useRef: (current: unknown) => ({ current }), useEffect: () => undefined,
}));
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());
// Order of the page's own state: stage, session, email, code, fixture code, typed word, busy, error.
const show = (stage: string, typed = "") => { state.values = [stage, null, "", "", "", typed, false, ""]; return renderToStaticMarkup(<DeleteAccount/>); };
const button = (html: string) => /<button[^>]*>Delete my account<\/button>/u.exec(html)![0];

it("says what goes, what stays and for how long before anyone signs in", () => {
  const html = show("email");
  for (const words of ["email address is removed", "signed out on every device", "the firm closes", "6 years after the job ends", "35 days", "400 days", "up to 30 days", "can&#x27;t be undone", "hello@completeworkshq.co.uk"]) expect(html).toContain(words);
  expect(html).not.toContain("Type DELETE");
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

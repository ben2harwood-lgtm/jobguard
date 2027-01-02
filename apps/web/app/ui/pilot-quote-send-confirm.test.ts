import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { confirmationStale, confirmationVersionLine, linkEnded, replacesFor, type Shown } from "./pilot-quote-send";

// Outside review A9.3: the open confirmation pins version, address AND total, and closes when a later read differs.
const shown: Shown = { revision: 3, recipient: "sam@example.com", totalPence: 100000 };
const view = (over: Record<string, unknown> = {}) => ({ quoteRevision: 3, quoteTotalPence: 100000, customer: { name: "Sam", email: "sam@example.com" }, lastLink: null, ...over }) as never;

it("names the pinned version and its own total, never a newer read's", () => {
  expect(confirmationVersionLine(shown)).toBe("It sends version 3 of your quote, £1,000.00 in total. If you change it before you tap Send now, nothing is sent and you can check it again.");
  expect(confirmationVersionLine({ ...shown, totalPence: null })).toMatch(/^It sends version 3 of your quote\. /u);
});

it("stays open only while a fresh read matches what it shows", () => {
  expect(confirmationStale(shown, view())).toBe(false);
  expect(confirmationStale(shown, view({ quoteRevision: 4, quoteTotalPence: 150000 }))).toBe(true);
  expect(confirmationStale(shown, view({ quoteTotalPence: 150000 }))).toBe(true);
  expect(confirmationStale(shown, view({ customer: { name: "Sam", email: "new@example.com" } }))).toBe(true);
  expect(confirmationStale(shown, null)).toBe(true);
});

it("the panel draws the version line from the pinned values and closes on a stale read", () => {
  const source = readFileSync(join(process.cwd(), "app/ui/pilot-quote-send.tsx"), "utf8");
  expect(source).toContain("{confirmationVersionLine(shown)}");
  expect(source).not.toMatch(/gbp\(view\.quoteTotalPence\)/u);
  expect(source).toMatch(/confirmationStale\(shown, view\)\) return;\s*setOpen\(false\); setShown\(null\); commandId\.current = null;/u);
});

// Outside review BA11: a version already sent goes again only as "Send a new link", naming the ended link; an old request names nothing.
const link = (over: Record<string, unknown> = {}) => ({ linkId: "0b6f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4", reference: "Q-0007", documentVersion: 3,
  sentAt: "2026-12-20T10:00:00Z", expiresAt: "2027-01-19T10:00:00Z", withdrawn: false, delivery: "sent" as const, quoteRevision: 3, recipient: "sam@example.com", ...over });
const now = Date.parse("2026-12-29T10:00:00Z");
const sam = { name: "Sam", email: "sam@example.com" };

it("offers a new link only for the same version once its link has ended", () => {
  expect(replacesFor({ quoteRevision: 3, customer: sam, lastLink: link() }, now)).toBeNull();
  expect(replacesFor({ quoteRevision: 3, customer: sam, lastLink: link({ withdrawn: true }) }, now)).toBe(link().linkId);
  expect(replacesFor({ quoteRevision: 3, customer: sam, lastLink: link({ delivery: "cancelled" }) }, now)).toBe(link().linkId);
  expect(replacesFor({ quoteRevision: 3, customer: sam, lastLink: link({ expiresAt: "2026-12-28T10:00:00Z" }) }, now)).toBe(link().linkId);
  expect(replacesFor({ quoteRevision: 4, customer: sam, lastLink: link({ withdrawn: true }) }, now)).toBeNull();
  expect(replacesFor({ quoteRevision: 3, customer: sam, lastLink: null }, now)).toBeNull();
  expect(linkEnded(link(), now)).toBe(false);
  // Second pre-review P2: a corrected address is a first send of its own, not "Send a new link".
  expect(replacesFor({ quoteRevision: 3, customer: { name: "Sam", email: "sam.new@example.com" }, lastLink: link({ withdrawn: true }) }, now)).toBeNull();
});

it("closes the confirmation when the link it would replace changes", () => {
  const open: Shown = { ...shown, replacesLinkId: link().linkId };
  expect(confirmationStale(open, view({ lastLink: link({ withdrawn: true }) }), now)).toBe(false);
  expect(confirmationStale(open, view({ lastLink: link({ linkId: "1b6f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4", withdrawn: true }) }), now)).toBe(true);
  expect(confirmationStale(open, view({ lastLink: link() }), now)).toBe(true);
  expect(confirmationStale(shown, view({ lastLink: link({ withdrawn: true }) }), now)).toBe(true);
});

it("sending again is one clear tap that says a new link will be emailed, and names the ended link", () => {
  const source = readFileSync(join(process.cwd(), "app/ui/pilot-quote-send.tsx"), "utf8");
  expect(source).toContain('"Send a new link to "');
  expect(source).toContain('"Email a new link now"');
  expect(source).toContain("This emails {view.customer.name || shown.recipient} a new link to this version.");
  expect(source).toMatch(/shown\.replacesLinkId \? \{ replacesLinkId: shown\.replacesLinkId \} : \{\}/u);
});

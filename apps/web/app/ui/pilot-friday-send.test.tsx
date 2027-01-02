import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { pilotFridayLinkWords, pilotFridayNeedsLink, pilotFridayCanReplace } from "./pilot-friday-send";

const now = Date.parse("2026-12-22T12:00:00Z");
const link = { linkId: "l1", commandId: "c1", week: "2026-12-21", sentAt: "2026-12-22T10:00:00Z", expiresAt: "2027-01-21T10:00:00Z", withdrawn: false,
  delivery: "sent" as const };

const sent = { commandId: "c1", sentAt: "2026-12-22T09:59:00Z" };

it("CW-47 Friday: the builder reads what happened to this week's link", () => {
  expect(pilotFridayLinkWords(link, null, now)).toBeNull();
  expect(pilotFridayLinkWords(link, sent, now)).toBe("Emailed 22 Dec 2026. The link works until 21 Jan 2027.");
  expect(pilotFridayLinkWords(null, sent, now)).toMatch(/^The update is saved, but the email to your customer wasn't sent/u);
  expect(pilotFridayLinkWords({ ...link, withdrawn: true }, sent, now)).toBe("Link withdrawn. You can send your customer a new link below.");
  expect(pilotFridayLinkWords({ ...link, delivery: "not_confirmed" }, sent, now)).toMatch(/^We couldn't confirm the email left/u);
  expect(pilotFridayLinkWords({ ...link, expiresAt: "2026-12-22T11:00:00Z" }, sent, now)).toBe("The link has ended. You can send your customer a new link below.");
});

it("CW-47 Friday: only an update with no link of its own is offered a link; a newer update's link is never ended from an older week", () => {
  // The newest link is an older update's: this one still needs its link.
  const olderLink = { ...link, commandId: "c0", sentAt: "2026-12-15T10:00:00Z" };
  expect(pilotFridayNeedsLink(olderLink, sent)).toBe(true);
  expect(pilotFridayNeedsLink(null, sent)).toBe(true);
  expect(pilotFridayNeedsLink(link, sent)).toBe(false);
  expect(pilotFridayNeedsLink(link, null)).toBe(false);
  // Last week's screen after this week's update was emailed: no resend, and the words say why.
  const lastWeek = { commandId: "c0", sentAt: "2026-12-15T09:00:00Z" };
  expect(pilotFridayNeedsLink(link, lastWeek)).toBe(false);
  expect(pilotFridayLinkWords(link, lastWeek, now)).toBe("You've sent a newer update since. Its link replaced this one.");
});

it("outside review P1 (Part 13): after withdrawing an unconfirmed or ended link for this update, a new link can be sent; never for an older update", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  const sent = { commandId: "c-this", sentAt: "2026-12-22T10:00:00Z" };
  const mine = { linkId: "l1", commandId: "c-this", week: "2026-12-21", sentAt: "2026-12-22T10:00:01Z", expiresAt: "2027-01-21T10:00:00Z", withdrawn: false, delivery: "sent" as const };
  expect(pilotFridayCanReplace({ ...mine, withdrawn: true }, sent, now)).toBe(true);
  expect(pilotFridayCanReplace({ ...mine, delivery: "cancelled" }, sent, now)).toBe(true);
  expect(pilotFridayCanReplace({ ...mine, expiresAt: "2026-12-22T11:00:00Z" }, sent, now)).toBe(true);
  // A live link (even an unconfirmed one) is withdrawn first, so nothing goes twice by accident.
  expect(pilotFridayCanReplace(mine, sent, now)).toBe(false);
  expect(pilotFridayCanReplace({ ...mine, delivery: "not_confirmed" }, sent, now)).toBe(false);
  // The newest link belongs to another (newer) update: this one is never offered again.
  expect(pilotFridayCanReplace({ ...mine, commandId: "c-newer", withdrawn: true }, sent, now)).toBe(false);
  expect(pilotFridayCanReplace(null, sent, now)).toBe(false);
  expect(pilotFridayCanReplace({ ...mine, withdrawn: true }, null, now)).toBe(false);
});

it("outside review A9.11: an ended link that was never confirmed says it has ended, which matches the button shown", () => {
  const update = { commandId: "c1", sentAt: "2026-11-27T10:00:00Z" } as unknown as Parameters<typeof pilotFridayLinkWords>[1];
  const ended = { linkId: "l1", commandId: "c1", sentAt: "2026-11-27T10:00:00Z", expiresAt: "2026-12-27T10:00:00Z", withdrawn: false, delivery: "not_confirmed" } as unknown as Parameters<typeof pilotFridayLinkWords>[0];
  const now = Date.parse("2026-12-28T10:00:00Z");
  expect(pilotFridayLinkWords(ended, update, now)).toBe("The link has ended. You can send your customer a new link below.");
  expect(pilotFridayCanReplace(ended, update, now)).toBe(true);
});

it("outside review BA13-3: an email still on its way is never reported as emailed", () => {
  expect(pilotFridayLinkWords({ ...link, delivery: "sending" }, sent, now)).toBe("Sending the email to your customer. Reload in a moment to check it left.");
});

it("outside review BA13-1/2: every send carries the shown address; a new link is its own send naming the ended link", () => {
  const source = readFileSync(join(process.cwd(), "app/ui/pilot-friday-send.tsx"), "utf8");
  expect(source).toContain(`body: JSON.stringify({ version: "pilot-friday-link.v1", commandId, expectedRecipient,`);
  expect(source).toContain(`...(replace ? { sendId: replace.sendId, replacesLinkId: replace.linkId } : {})`);
  expect(source).toContain(`replaceSendId.current ??= crypto.randomUUID();`);
  expect(source).toContain(`onClick={() => void replace(last.linkId)}>Send a new link to`);
  expect(source).toContain(`const commandId = await send(to);`);
  const screen = readFileSync(join(process.cwd(), "app/(designed)/jobs/[id]/friday-update/screen.tsx"), "utf8");
  expect(screen).toContain(`send={async to => (await run("send", to))?.commandId ?? null}`);
  expect(screen).toContain(`...(expectedRecipient ? { expectedRecipient } : {})`);
});

import { expect, it } from "vitest";
import { pilotFridayLinkWords, pilotFridayNeedsLink } from "./pilot-friday-send";

const now = Date.parse("2026-12-22T12:00:00Z");
const link = { linkId: "l1", commandId: "c1", week: "2026-12-21", sentAt: "2026-12-22T10:00:00Z", expiresAt: "2027-01-21T10:00:00Z", withdrawn: false,
  delivery: "sent" as const };

const sent = { commandId: "c1", sentAt: "2026-12-22T09:59:00Z" };

it("CW-47 Friday: the builder reads what happened to this week's link", () => {
  expect(pilotFridayLinkWords(link, null, now)).toBeNull();
  expect(pilotFridayLinkWords(link, sent, now)).toBe("Emailed 22 Dec 2026. The link works until 21 Jan 2027.");
  expect(pilotFridayLinkWords(null, sent, now)).toMatch(/^The update is saved, but the email to your customer wasn't sent/u);
  expect(pilotFridayLinkWords({ ...link, withdrawn: true }, sent, now)).toBe("Link withdrawn.");
  expect(pilotFridayLinkWords({ ...link, delivery: "not_confirmed" }, sent, now)).toMatch(/^We couldn't confirm the email left/u);
  expect(pilotFridayLinkWords({ ...link, expiresAt: "2026-12-22T11:00:00Z" }, sent, now)).toBe("The link has ended.");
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

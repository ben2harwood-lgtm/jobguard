import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pilotExtraLinkWords, pilotExtraReplaces } from "./pilot-extra-send";

const now = Date.parse("2026-12-22T12:00:00Z");
const link = { linkId: "l1", extraId: "e1", revision: 2, sentAt: "2026-12-22T10:00:00Z", expiresAt: "2027-01-21T10:00:00Z", withdrawn: false,
  delivery: "sent" as const, agreedAt: null };

it("CW-47 extras: the builder reads what happened to the extra's newest link", () => {
  expect(pilotExtraLinkWords(undefined, 2, now)).toBeNull();
  expect(pilotExtraLinkWords(link, 2, now)).toBe("Sent 22 Dec 2026. The link works until 21 Jan 2027.");
  expect(pilotExtraLinkWords({ ...link, agreedAt: "2026-12-22T11:00:00Z" }, 2, now)).toBe("Your customer agreed to this on 22 Dec 2026.");
  expect(pilotExtraLinkWords({ ...link, withdrawn: true }, 2, now)).toBe("Link withdrawn.");
  expect(pilotExtraLinkWords(link, 3, now)).toBe("The price changed since you sent it. Send it again so your customer sees the new price.");
  expect(pilotExtraLinkWords({ ...link, delivery: "not_confirmed" }, 2, now)).toMatch(/^We couldn't confirm the email left/u);
  expect(pilotExtraLinkWords({ ...link, expiresAt: "2026-12-22T11:00:00Z" }, 2, now)).toBe("The link has ended.");
});

it("outside review A9.11: an ended link that was never confirmed says it has ended, not to withdraw it", () => {
  const ended = { extraId: "x", revision: 1, linkId: "l", sentAt: "2026-11-01T10:00:00Z", expiresAt: "2026-12-01T10:00:00Z", withdrawn: false,
    delivery: "not_confirmed", agreedAt: null } as unknown as Parameters<typeof pilotExtraLinkWords>[0];
  expect(pilotExtraLinkWords(ended, 1, Date.parse("2026-12-26T10:00:00Z"))).toBe("The link has ended.");
});

it("outside review BA12-4/5: an email still sending never reads as sent, and an older price's agreement isn't shown for the new one", () => {
  expect(pilotExtraLinkWords({ ...link, delivery: "sending" }, 2, now)).toBe("The email is still being sent. Check back in a minute.");
  expect(pilotExtraLinkWords({ ...link, agreedAt: "2026-12-22T11:00:00Z" }, 3, now)).toBe("The price changed since you sent it. Send it again so your customer sees the new price.");
});

it("outside review BA12-2: a new link is offered only for the same price once its link has ended, and names that link", () => {
  expect(pilotExtraReplaces(undefined, 2, now)).toBeNull();
  expect(pilotExtraReplaces(link, 2, now)).toBeNull();
  expect(pilotExtraReplaces({ ...link, withdrawn: true }, 2, now)).toBe("l1");
  expect(pilotExtraReplaces({ ...link, delivery: "cancelled" }, 2, now)).toBe("l1");
  expect(pilotExtraReplaces({ ...link, expiresAt: "2026-12-22T11:00:00Z" }, 2, now)).toBe("l1");
  expect(pilotExtraReplaces({ ...link, withdrawn: true }, 3, now)).toBeNull();
  expect(pilotExtraReplaces({ ...link, withdrawn: true, agreedAt: "2026-12-22T11:00:00Z" }, 2, now)).toBeNull();
  const source = readFileSync(join(process.cwd(), "app/ui/pilot-extra-send.tsx"), "utf8");
  expect(source).toContain('"Send a new link to "');
  expect(source).toContain('"Email a new link now"');
  expect(source).toMatch(/commandId\.current \?\?= crypto\.randomUUID\(\);/u);
  expect(source).toMatch(/shown\.replacesLinkId \? \{ replacesLinkId: shown\.replacesLinkId \} : \{\}/u);
});

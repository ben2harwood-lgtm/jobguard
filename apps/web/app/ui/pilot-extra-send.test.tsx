import { expect, it } from "vitest";
import { pilotExtraLinkWords } from "./pilot-extra-send";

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

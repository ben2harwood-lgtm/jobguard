import { describe, expect, it, vi } from "vitest";
import { pilotCustomerEmailDecision } from "./auth/pilot-customer-email-decision.js";
import { BrevoPilotCustomerEmail, PilotCustomerEmailUnavailable, pilotCustomerMessage } from "./pilot-customer-email.js";

const approved = Object.freeze({ id: "D04", policyVersion: "d04_pilot_customer_email_brevo_v1", status: "approved" } as const);
const env = { JOBGUARD_ENV: "pilot_no_charge", JOBGUARD_PILOT_BREVO_KEY: "xkeysib-test-only-not-a-real-key-000000", JOBGUARD_PILOT_SENDER: "no-reply@completeworkshq.co.uk" };
const quote = { version: "pilot-customer-email.v1", category: "quote_link", environment: "pilot_no_charge", to: "Sam@Example.com",
  customerName: "Sam Lee", firmName: "Lee & Sons Building", replyTo: "office@leeandsons.example.com", reference: "Q-0007",
  link: "https://pilot.completeworkshq.co.uk/customer/sign-in#a/b/c/secret" } as const;
const okFetch = () => vi.fn(async () => ({ ok: true, status: 201 }));

describe("CW-47 pilot customer email (Brevo)", () => {
  it("ships its own narrow D04 entry, approved for this policy version only", () => {
    expect(pilotCustomerEmailDecision).toEqual(approved);
    expect(Object.isFrozen(pilotCustomerEmailDecision)).toBe(true);
  });

  it("is sent as the builder's firm, replies go to the builder, and it never names JobGuard or asks for payment", () => {
    const { senderName, subject, text } = pilotCustomerMessage(quote);
    expect(senderName).toBe("Lee & Sons Building via Complete Works");
    expect(subject).toBe("Your quote from Lee & Sons Building (Q-0007)");
    expect(text).toContain(quote.link);
    expect(text).toContain("works for 30 days, or until Lee & Sons Building sends a new version");
    expect(text).toContain("Questions? Reply to this email or contact Lee & Sons Building directly.");
    expect(`${senderName} ${subject} ${text}`).not.toMatch(/jobguard|pay now|payment|card/iu);
  });

  it("CW-47 extras: like the quote email, no prices or work in the email; it asks only to open and agree, never to pay", () => {
    const extra = { ...quote, category: "extra_link" } as const;
    const { senderName, subject, text } = pilotCustomerMessage(extra);
    expect(senderName).toBe("Lee & Sons Building via Complete Works");
    expect(subject).toBe("An extra for your job from Lee & Sons Building (Q-0007)");
    expect(text).toContain("Lee & Sons Building has added an extra to your job (Q-0007).");
    expect(text).toContain(`if you're happy, agree to it: ${quote.link}`);
    expect(text).not.toMatch(/£|VAT/u);
    expect(text).toContain("works for 30 days, or until Lee & Sons Building changes this extra");
    expect(`${senderName} ${subject} ${text}`).not.toMatch(/jobguard|pay now|payment|card/iu);
  });

  it("CW-47 extras: no email can carry the extra's words or price", async () => {
    const fetch = okFetch();
    const sender = new BrevoPilotCustomerEmail(env, fetch, approved);
    const refused = { kind: "outcome_unknown", code: "PILOT_MESSAGE_INVALID" };
    await expect(sender.deliver({ ...quote, category: "extra_link", extra: "x", price: "£1.00" })).resolves.toEqual(refused);
    await expect(sender.deliver({ ...quote, category: "friday_update" })).resolves.toEqual(refused);
    await expect(sender.deliver({ ...quote, category: "friday_link", thisWeek: ["x"] })).resolves.toEqual(refused);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("CW-47 Friday update: names the week, links to the update, no work lines or prices in the email", () => {
    const { senderName, subject, text } = pilotCustomerMessage({ ...quote, category: "friday_link", reference: "week of 21 December 2026" });
    expect(senderName).toBe("Lee & Sons Building via Complete Works");
    expect(subject).toBe("Your Friday update from Lee & Sons Building (week of 21 December 2026)");
    expect(text).toContain(`Read it here: ${quote.link}`);
    expect(text).toContain("works for 30 days, or until Lee & Sons Building sends the next update");
    expect(`${senderName} ${subject} ${text}`).not.toMatch(/jobguard|pay|£|practice/iu);
  });

  it("HO-SEND handover pack: links to the pack, says until when, no pack contents, prices or payment in the email", async () => {
    const handover = { ...quote, category: "handover_link", reference: "21 January 2027",
      link: "https://pilot.completeworkshq.co.uk/handover/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG" } as const;
    const { senderName, subject, text } = pilotCustomerMessage(handover);
    expect(senderName).toBe("Lee & Sons Building via Complete Works");
    expect(subject).toBe("Your handover pack from Lee & Sons Building");
    expect(text).toContain(`Open it here: ${handover.link}`);
    expect(text).toContain("works until 21 January 2027, or until Lee & Sons Building sends a newer pack");
    expect(`${senderName} ${subject} ${text}`).not.toMatch(/jobguard|pay|£|practice|invoice/iu);
    const fetch = okFetch();
    const refused = { kind: "outcome_unknown", code: "PILOT_MESSAGE_INVALID" };
    await expect(new BrevoPilotCustomerEmail(env, fetch, approved).deliver({ ...handover, content: { photos: [] } })).resolves.toEqual(refused);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends one request with the firm as sender name and the builder as Reply-To", async () => {
    const fetch = okFetch();
    await expect(new BrevoPilotCustomerEmail(env, fetch, approved).deliver(quote)).resolves.toEqual({ kind: "succeeded", providerReference: "brevo:Q-0007" });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, { body: string; headers: Record<string, string> }];
    expect(url).toBe("https://api.brevo.com/v3/smtp/email");
    const body = JSON.parse(init.body);
    expect(body.sender).toEqual({ email: "no-reply@completeworkshq.co.uk", name: "Lee & Sons Building via Complete Works" });
    expect(body.replyTo).toEqual({ email: "office@leeandsons.example.com" });
    expect(body.to).toEqual([{ email: "sam@example.com", name: "Sam Lee" }]);
  });

  it("reports a refused or lost answer as not confirmed and never retries", async () => {
    const refused = vi.fn(async () => ({ ok: false, status: 401 }));
    await expect(new BrevoPilotCustomerEmail(env, refused, approved).deliver(quote)).resolves.toEqual({ kind: "outcome_unknown", code: "BREVO_401" });
    expect(refused).toHaveBeenCalledTimes(1);
    const lost = vi.fn(async () => { throw new Error("socket hang up"); });
    await expect(new BrevoPilotCustomerEmail(env, lost, approved).deliver(quote)).resolves.toEqual({ kind: "outcome_unknown", code: "BREVO_NO_ANSWER" });
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("refuses outside the pilot, without a key, or under any other decision, with zero network calls", () => {
    const fetch = okFetch();
    for (const environment of ["synthetic_demo", "production", undefined]) {
      expect(() => new BrevoPilotCustomerEmail({ ...env, JOBGUARD_ENV: environment }, fetch, approved)).toThrow(PilotCustomerEmailUnavailable);
    }
    expect(() => new BrevoPilotCustomerEmail({ JOBGUARD_ENV: "pilot_no_charge" }, fetch, approved)).toThrow(PilotCustomerEmailUnavailable);
    for (const decision of [{ ...approved, status: "proposed" }, { ...approved, policyVersion: "d04_pilot_identity_email_brevo_v1" }, { ...approved, id: "D01" }] as const) {
      expect(() => new BrevoPilotCustomerEmail(env, fetch, decision)).toThrow(PilotCustomerEmailUnavailable);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a made-up (.invalid) address and anything but an https link", async () => {
    const fetch = okFetch(), email = new BrevoPilotCustomerEmail(env, fetch, approved);
    await expect(email.deliver({ ...quote, to: "customer@jobguard-v2.invalid" })).rejects.toThrow(PilotCustomerEmailUnavailable);
    const refused = { kind: "outcome_unknown", code: "PILOT_MESSAGE_INVALID" };
    await expect(email.deliver({ ...quote, link: "http://pilot.completeworkshq.co.uk/x" })).resolves.toEqual(refused);
    await expect(email.deliver({ ...quote, category: "payment_request" })).resolves.toEqual(refused);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends for the longest names a builder can save (firm 120, customer 160), and a message that still doesn't fit is 'not confirmed', never a throw", async () => {
    const fetchImpl = okFetch();
    const adapter = new BrevoPilotCustomerEmail(env, fetchImpl);
    await expect(adapter.deliver({ ...quote, firmName: "F".repeat(120), customerName: "C".repeat(160) }))
      .resolves.toEqual({ kind: "succeeded", providerReference: "brevo:Q-0007" });
    await expect(adapter.deliver({ ...quote, customerName: "C".repeat(161) })).resolves.toEqual({ kind: "outcome_unknown", code: "PILOT_MESSAGE_INVALID" });
    await expect(adapter.deliver({ ...quote, link: "http://pilot.completeworkshq.co.uk/x" })).resolves.toEqual({ kind: "outcome_unknown", code: "PILOT_MESSAGE_INVALID" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

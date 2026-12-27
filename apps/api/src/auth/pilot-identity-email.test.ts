import { describe, expect, it, vi } from "vitest";
import { FixtureIdentityEmail } from "./identity-email.js";
import { pilotIdentityEmailDecision } from "./pilot-email-decision.js";
import { BrevoPilotIdentityEmail, PilotEmailUnavailable, identityEmailFor, pilotMessageText, pilotSenderName } from "./pilot-identity-email.js";
import { BRAND_NAME } from "@jobguard/core";

const approvedD04 = Object.freeze({ id: "D04", policyVersion: "d04_pilot_identity_email_brevo_v1", status: "approved" } as const);

const key = "xkeysib-test-only-not-a-real-key-000000";
const settings = { JOBGUARD_PILOT_BREVO_KEY: key, JOBGUARD_PILOT_SENDER: "no-reply@example.co.uk" };
const challenge = { version: "identity-email.v1", category: "identity_challenge", challengeId: "6f1c2b0e-3f7a-4d7e-9a51-2a6c0a4b9e11",
  email: "Builder@Example.co.uk", code: "12345678", environment: "pilot_no_charge" } as const;
const okFetch = () => vi.fn(async () => ({ ok: true, status: 201 }));

describe("P3 identity email routes", () => {
  it("keeps the catcher as the default for the rehearsal stack", () => {
    expect(identityEmailFor("synthetic_demo", settings)).toBeInstanceOf(FixtureIdentityEmail);
  });

  it("ships the narrow D04 entry approved for this one policy version only", () => {
    expect(pilotIdentityEmailDecision).toEqual(approvedD04);
    expect(Object.isFrozen(pilotIdentityEmailDecision)).toBe(true);
  });

  it("refuses pilot under any decision other than the approved narrow entry: no transport and zero network calls", () => {
    const fetch = okFetch();
    for (const decision of [{ ...approvedD04, status: "proposed" }, { ...approvedD04, id: "D01" }, { ...approvedD04, policyVersion: "other_v2" }] as const) {
      expect(() => identityEmailFor("pilot_no_charge", settings, fetch, decision)).toThrow(PilotEmailUnavailable);
    }
    // The broad D04 policy version does not approve this route either.
    expect(() => identityEmailFor("pilot_no_charge", settings, fetch, { ...approvedD04, policyVersion: "provider_residency_policy_v1" })).toThrow(PilotEmailUnavailable);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses pilot without a key even when approved, and never falls back to the catcher", () => {
    expect(() => identityEmailFor("pilot_no_charge", {}, okFetch(), approvedD04)).toThrow(PilotEmailUnavailable);
    expect(() => identityEmailFor("pilot_no_charge", { JOBGUARD_PILOT_SENDER: "no-reply@example.co.uk" }, okFetch(), approvedD04)).toThrow(PilotEmailUnavailable);
  });

  it("has no approved route for production", () => {
    expect(() => identityEmailFor("production", settings, okFetch(), approvedD04)).toThrow(PilotEmailUnavailable);
  });

  it("sends a sign-in code to Brevo with only the code in the message", async () => {
    const fetch = okFetch();
    const route = identityEmailFor("pilot_no_charge", settings, fetch, approvedD04);
    await expect(route.deliver(challenge)).resolves.toEqual({ environment: "pilot_no_charge", externalActions: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, { headers: Record<string, string>; body: string }];
    expect(url).toBe("https://api.brevo.com/v3/smtp/email");
    expect(init.headers["api-key"]).toBe(key);
    const body = JSON.parse(init.body);
    expect(body.to).toEqual([{ email: "builder@example.co.uk" }]);
    expect(body.sender.email).toBe("no-reply@example.co.uk");
    const sent = `${body.subject}\n${body.textContent}`;
    expect(sent).toContain("12345678");
    for (const secret of [challenge.challengeId, key]) expect(sent).not.toContain(secret);
  });

  it("direct transport construction cannot bypass D04, and makes zero network calls", async () => {
    const fetch = okFetch();
    for (const decision of [{ ...approvedD04, status: "proposed" }, { ...approvedD04, id: "D01" }, { ...approvedD04, policyVersion: "other_v2" }] as const) {
      expect(() => new BrevoPilotIdentityEmail(settings, fetch, decision)).toThrow(PilotEmailUnavailable);
    }
    // A decision that is unapproved after construction is re-checked before every send.
    const mutable: { id: string; policyVersion: string; status: string } = { ...approvedD04 };
    const route = new BrevoPilotIdentityEmail(settings, fetch, mutable as typeof approvedD04);
    mutable.status = "proposed";
    await expect(route.deliver(challenge)).rejects.toThrow(PilotEmailUnavailable);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses any other message kind before the network call", async () => {
    const fetch = okFetch();
    const route = new BrevoPilotIdentityEmail(settings, fetch, approvedD04);
    for (const category of ["customer_quote", "customer_message", "payment_request", "crew_text"]) {
      await expect(route.deliver({ ...challenge, category })).rejects.toThrow();
    }
    await expect(route.deliver({ ...challenge, extra: "customer body" })).rejects.toThrow();
    await expect(route.deliver({ ...challenge, environment: "synthetic_demo" })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses fictional .invalid recipients and non-pilot environments", () => {
    const route = new BrevoPilotIdentityEmail(settings, okFetch(), approvedD04);
    expect(() => route.assertRecipient("builder@jobguard-v2.invalid", "pilot_no_charge")).toThrow();
    expect(() => route.assertRecipient("builder@example.co.uk", "synthetic_demo")).toThrow();
    expect(() => route.assertRecipient("builder@example.co.uk", "pilot_no_charge")).not.toThrow();
  });

  it("reports a provider refusal as a failed delivery", async () => {
    const route = new BrevoPilotIdentityEmail(settings, vi.fn(async () => ({ ok: false, status: 401 })), approvedD04);
    await expect(route.deliver(challenge)).rejects.toThrow(PilotEmailUnavailable);
  });

  it("owner invite carries only the https link", () => {
    const invite = { version: "identity-email.v1", category: "pilot_owner_invite", invitationId: challenge.challengeId,
      email: "owner@example.co.uk", link: "https://pilot.example.co.uk/invite/abc", environment: "pilot_no_charge" } as const;
    const { text } = pilotMessageText(invite);
    expect(text).toContain(invite.link);
    expect(text).not.toContain(invite.invitationId);
  });
});

describe("PH-2 the sign-in emails say Complete Works", () => {
  const invite = { version: "identity-email.v1", category: "pilot_owner_invite", invitationId: "0b8d6f7a-1c2e-4f3a-9b4c-5d6e7f8a9b0c",
    email: "builder@example.co.uk", link: "https://example.co.uk/invite/abc", environment: "pilot_no_charge" } as const;

  it("renders both emails from the brand constant, with no JobGuard anywhere", () => {
    expect(BRAND_NAME).toBe("Complete Works");
    for (const message of [challenge, invite]) {
      const { subject, text } = pilotMessageText(message);
      expect(subject).toContain("Complete Works");
      expect(text).toContain("Complete Works");
      expect(`${subject}\n${text}`).not.toMatch(/job\s*guard/iu);
    }
  });

  it("sends through a fake provider as Complete Works; a setting can't rename the sender or leak the key", async () => {
    const fetch = okFetch();
    const route = new BrevoPilotIdentityEmail({ ...settings, JOBGUARD_PILOT_SENDER_NAME: "JobGuard" }, fetch, approvedD04);
    for (const message of [challenge, invite]) await route.deliver(message);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const call of fetch.mock.calls as unknown as [string, { body: string }][]) {
      const body = JSON.parse(call[1].body);
      expect(body.sender).toEqual({ email: "no-reply@example.co.uk", name: "Complete Works" });
      expect(call[1].body).not.toMatch(/job\s*guard/iu);
      expect(call[1].body).not.toContain(key);
    }
    expect(pilotSenderName).toBe(BRAND_NAME);
  });
});

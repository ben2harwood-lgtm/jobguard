import { beforeEach, describe, expect, it, vi } from "vitest";

const commandId = "7a1c2e3f-4b5d-4e6f-8a9b-0c1d2e3f4a5b", releaseId = "0b6f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4";
const h = vi.hoisted(() => ({
  mode: "pilot" as string, details: null as unknown, calls: [] as string[], released: [] as unknown[], replay: false,
  recipient: "sam@example.com", emailed: null as string | null, outcomes: [] as unknown[], releaseError: null as Error | null,
}));
vi.mock("@jobguard/db", () => {
  class HandoverReleaseError extends Error { constructor(readonly code: string) { super(code); } }
  class PracticeAccessError extends Error { constructor(readonly code: string) { super(code); } }
  const row = () => ({ releaseId, version: 2, recipient: h.recipient, releasedAt: "2026-12-22T20:00:00.000Z",
    expiresAt: "2027-01-21T20:00:00.000Z", acknowledgedAt: null, superseded: false, emailed: h.emailed });
  return {
    HandoverReleaseError, PracticeAccessError,
    requireV2Features: vi.fn(async () => { if (h.mode !== "pilot") throw new Error("SYNTHETIC_MODE_REQUIRED"); return "pilot"; }),
    practiceMaterialPool: (pool: unknown) => pool,
    V2PilotQuoteSendRepository: class { async sendDetails() { h.calls.push("details"); return h.details; } },
    HandoverReleaseRepository: class {
      async release(_context: unknown, jobId: string, session: string, raw: unknown, options: unknown) {
        h.calls.push("release"); h.released.push({ jobId, session, raw, options });
        if (h.releaseError) throw h.releaseError;
        return { release: row(), token: h.replay ? null : "TOKEN", replayed: h.replay, recipient: h.recipient };
      }
      async recordEmailOutcome(_context: unknown, _jobId: string, id: string, outcome: { kind: string }) {
        h.calls.push(`outcome:${id}`); h.outcomes.push(outcome); h.emailed = outcome.kind === "succeeded" ? "sent" : "not_confirmed"; return row();
      }
    },
  };
});
vi.mock("../practice-access.js", () => ({ PracticeAccess: class { async job() { return { context: { tenantId: "t" }, digest: "d".repeat(64) }; } } }));

const { PilotHandoverSendApplication, pilotHandoverSendFailure, handoverLinkUntil } = await import("./pilot-handover-send.application.js");
const { HandoverReleaseError } = await import("@jobguard/db");
const job = "5cc8d134-3b1f-41be-91f2-0f5b2a70cb6d";
const command = { version: "pilot-handover-send.v1", commandId, handoverVersion: 2, recipient: "sam@example.com" };
const saved = { customer: { customerId: "c1", name: "Sam Lee", email: "sam@example.com" }, firm: { name: "Lee & Sons", email: "office@lee.example.com" } };
const email = (answer: unknown = { kind: "succeeded", providerReference: "brevo:21 January 2027" }) => ({ deliver: vi.fn(async () => answer) });
const app = (mail: { deliver: ReturnType<typeof vi.fn> } = email(), origin = "https://pilot.completeworkshq.co.uk") =>
  ({ mail, app: new PilotHandoverSendApplication({} as never, "session", { origin, digest: value => value, email: mail as never },
    () => Date.parse("2026-12-22T20:00:00Z")) });
beforeEach(() => { Object.assign(h, { mode: "pilot", details: saved, calls: [], released: [], replay: false, recipient: "sam@example.com",
  emailed: null, outcomes: [], releaseError: null }); });

describe("HO-SEND pilot handover email", () => {
  it("refuses outside the V2 pilot before reading anything or sending", async () => {
    h.mode = "rehearsal";
    const { app: send, mail } = app();
    await expect(send.view(job)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    await expect(send.send(job, command)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    expect(h.calls).toEqual([]);
    expect(mail.deliver).not.toHaveBeenCalled();
  });

  it("shows who it goes to and the exact email before the tap, and sends nothing", async () => {
    const { app: send, mail } = app();
    const view = await send.view(job);
    expect(view).toMatchObject({ available: true, blocked: null, customer: { email: "sam@example.com" } });
    expect(view.message?.subject).toBe("Your handover pack from Lee & Sons");
    expect(view.message?.text).toContain("works until 21 January 2027");
    expect(h.calls).toEqual(["details"]);
    expect(mail.deliver).not.toHaveBeenCalled();
  });

  it("releases with the pilot claim, then emails the job's SAVED customer the one link, once, and records the answer", async () => {
    const { app: send, mail } = app();
    await expect(send.send(job, { ...command, to: "someone@else.example.com" })).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
    await expect(send.send(job, command)).resolves.toMatchObject({ outcome: "sent", to: "sam@example.com", release: { emailed: "sent" } });
    expect(h.calls).toEqual(["details", "release", `outcome:${releaseId}`]);
    expect(h.released[0]).toEqual({ jobId: job, session: "session", options: { pilot: true, expectedRecipient: "sam@example.com" },
      raw: { version: "v2-handover-release-command.v1", commandId, handoverVersion: 2, expiresInDays: 30 } });
    expect(mail.deliver).toHaveBeenCalledTimes(1);
    expect(mail.deliver).toHaveBeenCalledWith({ version: "pilot-customer-email.v1", category: "handover_link", environment: "pilot_no_charge",
      to: "sam@example.com", customerName: "Sam Lee", firmName: "Lee & Sons", replyTo: "office@lee.example.com",
      reference: handoverLinkUntil("2027-01-21T20:00:00.000Z"), link: "https://pilot.completeworkshq.co.uk/handover/TOKEN" });
    expect(handoverLinkUntil("2027-01-21T20:00:00.000Z")).toBe("21 January 2027");
  });

  it("a repeat of the same tap sends nothing, and says what happened to the first email", async () => {
    const { app: send, mail } = app();
    h.replay = true; h.emailed = "sent";
    await expect(send.send(job, command)).resolves.toMatchObject({ outcome: "already_sent" });
    h.emailed = "claimed";
    await expect(send.send(job, command)).resolves.toMatchObject({ outcome: "unknown" });
    expect(mail.deliver).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual([]);
  });

  it("a lost or refused provider answer, or a throw, is recorded as not confirmed and never retried", async () => {
    for (const mail of [email({ kind: "outcome_unknown", code: "BREVO_503" }), { deliver: vi.fn(async () => { throw new Error("socket"); }) }]) {
      h.outcomes = [];
      const { app: send } = app(mail);
      await expect(send.send(job, command)).resolves.toMatchObject({ outcome: "not_confirmed" });
      expect(mail.deliver).toHaveBeenCalledTimes(1);
      expect(h.outcomes).toHaveLength(1);
      expect(h.outcomes[0]).toMatchObject({ kind: "outcome_unknown" });
    }
  });

  it("never emails an address other than the one the release read", async () => {
    const { app: send, mail } = app();
    h.recipient = "new@example.com";
    await expect(send.send(job, command)).resolves.toMatchObject({ outcome: "not_confirmed" });
    expect(mail.deliver).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual([{ kind: "outcome_unknown", code: "PILOT_SEND_MISMATCH" }]);
  });

  it("refuses before releasing with no real customer email, no firm email, or no https origin", async () => {
    for (const details of [{ ...saved, customer: null }, { ...saved, customer: { ...saved.customer, email: "customer@jobguard-v2.invalid" } }]) {
      h.details = details;
      await expect(app().app.send(job, command)).rejects.toMatchObject({ code: "CUSTOMER_EMAIL_REQUIRED" });
    }
    h.details = { ...saved, firm: { name: "Lee & Sons", email: null } };
    await expect(app().app.send(job, command)).rejects.toMatchObject({ code: "FIRM_DETAILS_REQUIRED" });
    h.details = saved;
    await expect(app(email(), "http://127.0.0.1:3400").app.send(job, command)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    expect(h.calls).not.toContain("release");
  });

  it("U7-P1-1: the release is bound to the address the builder was shown, and a tap without one sends nothing", async () => {
    const { app: send, mail } = app();
    await send.send(job, { ...command, recipient: "Sam@Example.com" });
    expect(h.released).toMatchObject([{ options: { pilot: true, expectedRecipient: "Sam@Example.com" } }]);
    h.calls = [];
    const { version, commandId: id, handoverVersion } = command;
    await expect(send.send(job, { version, commandId: id, handoverVersion })).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
    expect(h.calls).toEqual([]);
    expect(mail.deliver).toHaveBeenCalledTimes(1);
  });

  it("U7-P1-1: a customer email changed since the builder checked it is a plain 409 the screen explains", () => {
    expect(pilotHandoverSendFailure(new HandoverReleaseError("HANDOVER_RECIPIENT_CHANGED"))).toEqual({ status: 409, code: "HANDOVER_RECIPIENT_CHANGED" });
  });

  it("maps G3's refusals and the CW-47 list; anything else is a plain 503", async () => {
    expect(pilotHandoverSendFailure(new HandoverReleaseError("HANDOVER_SITE_NOT_COMPLETE"))).toEqual({ status: 409, code: "HANDOVER_SITE_NOT_COMPLETE" });
    expect(pilotHandoverSendFailure(new HandoverReleaseError("HANDOVER_NO_RECIPIENT"))).toEqual({ status: 409, code: "CUSTOMER_EMAIL_REQUIRED" });
    expect(pilotHandoverSendFailure(new HandoverReleaseError("HANDOVER_RELEASE_NOT_FOUND"))).toEqual({ status: 404, code: "HANDOVER_RELEASE_NOT_FOUND" });
    expect(pilotHandoverSendFailure(new Error("relation app.x does not exist"))).toEqual({ status: 503, code: "PILOT_SEND_FAILED" });
  });
});

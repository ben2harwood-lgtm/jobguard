import { beforeEach, describe, expect, it, vi } from "vitest";

const extraId = "30eb625d-ce75-47ee-bbb8-9cfddc3a577a", linkId = "0b6f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4";
const h = vi.hoisted(() => ({
  mode: "pilot" as string, details: null as unknown, extra: null as unknown, issueError: null as Error | null, issued: [] as unknown[],
  calls: [] as string[], adapterResult: null as unknown, links: [] as unknown[], withdrawAnswer: "withdrawn" as string | Error,
}));
vi.mock("@jobguard/db", () => ({
  requireV2Features: vi.fn(async () => { if (h.mode !== "pilot") throw new Error("SYNTHETIC_MODE_REQUIRED"); return "pilot"; }),
  customerSigninLink: (reference: string) => `/customer/sign-in#${reference.split(":")[1]!.split("/").slice(0, 3).join("/")}/SECRET`,
  V2PilotQuoteSendRepository: class {
    async sendDetails() { h.calls.push("details"); return h.details; }
    async withdraw(_context: unknown, jobId: string, _digest: string, link: string) {
      h.calls.push(`withdraw:${jobId}:${link}`); if (h.withdrawAnswer instanceof Error) throw h.withdrawAnswer; return h.withdrawAnswer;
    }
  },
  V2PilotExtraSendRepository: class {
    async extra(_context: unknown, _jobId: string, id: string) { h.calls.push(`extra:${id}`); return h.extra; }
    async links() { return h.links; }
    async issueLink(_context: unknown, input: unknown) { h.calls.push("issueLink"); h.issued.push(input); if (h.issueError) throw h.issueError; return { outboxId: "outbox-1" }; }
  },
  ActionExecutor: class {
    constructor(_pool: unknown, private readonly adapters: Map<string, { deliver: (a: unknown, link: string) => Promise<unknown> }>) {}
    async execute() {
      h.calls.push("deliver");
      h.adapterResult = await this.adapters.get("brevo_customer_link")!.deliver({ recipient: "sam@example.com" }, "/customer/sign-in#t/j/c/SECRET");
      h.links = [{ linkId, extraId, revision: 2, delivery: (h.adapterResult as { kind: string }).kind === "succeeded" ? "sent" : "not_confirmed" }];
    }
  },
}));
vi.mock("../practice-access.js", () => ({ PracticeAccess: class { async job() { return { context: { tenantId: "t" }, digest: "d".repeat(64) }; } } }));

const { PilotExtraSendApplication } = await import("./pilot-extra-send.application.js");
const { pilotQuoteSendFailure } = await import("./pilot-quote-send.application.js");
const job = "5cc8d134-3b1f-41be-91f2-0f5b2a70cb6d";
const commandId = "6b2f7e3a-9c1d-4e5f-8a7b-0c1d2e3f4a5b", endedLink = "7c3a8f4b-0d2e-4f6a-9b8c-1d2e3f4a5b6c";
const command = { version: "pilot-extra-send.v1", extraId, revision: 2, expectedRecipient: "sam@example.com", expectedTotalPence: 10200, commandId };
const saved = { customer: { customerId: "c1", name: "Sam Lee", email: "sam@example.com" }, firm: { name: "Lee & Sons", email: "office@lee.example.com" } };
const tile = (vatCharged = true, state = "priced") => ({ extra: { id: extraId, revisionId: "11111111-2222-4333-8444-555555555555", revision: 2, hash: "a".repeat(64),
  description: "Replace the cracked floor tile", pence: 8500, state }, vatCharged, reference: "Q-0007" });
const email = () => ({ deliver: vi.fn(async () => ({ kind: "succeeded" as const, providerReference: "brevo:Q-0007" })) });
const app = (mail: { deliver: ReturnType<typeof vi.fn> } = email(), origin = "https://pilot.completeworkshq.co.uk") =>
  ({ mail, app: new PilotExtraSendApplication({} as never, "session", { origin, digest: value => `digest:${value}`.padEnd(64, "0"), email: mail as never }) });
beforeEach(() => { Object.assign(h, { mode: "pilot", details: saved, extra: tile(), issueError: null, issued: [], calls: [], adapterResult: null, links: [], withdrawAnswer: "withdrawn" }); });

describe("CW-47 pilot extras send", () => {
  it("refuses outside the V2 pilot before reading anything or sending", async () => {
    h.mode = "rehearsal";
    const { app: send, mail } = app();
    await expect(send.view(job, extraId)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    await expect(send.send(job, command)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    await expect(send.withdraw(job, { version: "pilot-extra-withdraw.v1", linkId })).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    expect(h.calls).toEqual([]);
    expect(mail.deliver).not.toHaveBeenCalled();
  });

  it("sends one email about one extra revision to the job's SAVED customer, never to an address from the page", async () => {
    const { app: send, mail } = app();
    await expect(send.send(job, { ...command, recipient: "someone@else.example.com" })).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
    await expect(send.send(job, command)).resolves.toMatchObject({ outcome: "sent", to: "sam@example.com", link: { linkId } });
    expect(h.calls).toEqual(["details", `extra:${extraId}`, "issueLink", "deliver"]);
    expect(mail.deliver).toHaveBeenCalledTimes(1);
    expect(mail.deliver).toHaveBeenCalledWith(expect.objectContaining({ category: "extra_link", to: "sam@example.com", customerName: "Sam Lee",
      firmName: "Lee & Sons", replyTo: "office@lee.example.com", reference: "Q-0007", link: "https://pilot.completeworkshq.co.uk/customer/sign-in#t/j/c/SECRET/extra" }));
    expect(h.issued[0]).toMatchObject({ jobId: job, customerId: "c1", extraId, revision: 2,
      reference: expect.stringMatching(/^customer-extra-signin-reference\.v1:t\/[^/]+\/c1\/11111111-2222-4333-8444-555555555555\/[A-Za-z0-9_-]{43}$/u) });
  });

  it("follows the accepted quote's VAT on the Send screen; the email itself carries no price", async () => {
    expect((await app().app.view(job, extraId)).extra?.price).toBe("£85.00 plus VAT £17.00 (£102.00 in total)");
    h.extra = tile(false);
    const view = await app().app.view(job, extraId);
    expect(view.extra?.price).toBe("£85.00 (no VAT charged)");
    expect(view.extra?.message?.text).not.toMatch(/£|VAT/u);
    const { app: send, mail } = app();
    await send.send(job, { ...command, expectedTotalPence: 8500 });
    expect(JSON.stringify(mail.deliver.mock.calls[0])).not.toMatch(/£|VAT|price|tile/iu);
  });

  it("sends nothing when the extra changed, was answered, or is unknown", async () => {
    const { app: send, mail } = app();
    await expect(send.send(job, { ...command, revision: 1 })).rejects.toMatchObject({ code: "EXTRA_CHANGED" });
    h.extra = tile(true, "approved");
    await expect(send.send(job, command)).rejects.toMatchObject({ code: "EXTRA_CHANGED" });
    h.extra = null;
    await expect(send.send(job, command)).rejects.toMatchObject({ code: "NOT_FOUND" });
    h.extra = tile(); h.issueError = new Error("EXTRA_CHANGED");
    await expect(send.send(job, command)).rejects.toMatchObject({ code: "EXTRA_CHANGED" });
    expect(mail.deliver).not.toHaveBeenCalled();
    expect(pilotQuoteSendFailure(new Error("EXTRA_CHANGED"))).toEqual({ status: 409, code: "EXTRA_CHANGED" });
  });

  it("a repeat tap or retry finds the live link and sends nothing", async () => {
    h.issueError = new Error("EXTRA_LINK_ALREADY_SENT");
    const { app: send, mail } = app();
    await expect(send.send(job, command)).resolves.toMatchObject({ outcome: "already_sent", to: "sam@example.com" });
    expect(h.calls).not.toContain("deliver");
    expect(mail.deliver).not.toHaveBeenCalled();
  });

  it("reports a lost provider answer as not confirmed", async () => {
    const mail = { deliver: vi.fn(async () => ({ kind: "outcome_unknown" as const, code: "BREVO_NO_ANSWER" })) };
    await expect(app(mail).app.send(job, command)).resolves.toMatchObject({ outcome: "not_confirmed" });
    expect(mail.deliver).toHaveBeenCalledTimes(1);
  });

  it("is unavailable without a saved customer email, a firm email, or an https pilot address", async () => {
    h.details = { ...saved, customer: { ...saved.customer, email: "customer@jobguard-v2.invalid" } };
    await expect(app().app.send(job, command)).rejects.toMatchObject({ code: "CUSTOMER_EMAIL_REQUIRED" });
    h.details = { ...saved, firm: { name: "Lee & Sons", email: "builder@example.invalid" } };
    await expect(app().app.send(job, command)).rejects.toMatchObject({ code: "FIRM_DETAILS_REQUIRED" });
    h.details = saved;
    await expect(app(email(), "http://127.0.0.1:3400").app.send(job, command)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    expect(h.calls).not.toContain("issueLink");
  });

  it("shows the exact email before the tap, with no payment wording", async () => {
    const view = await app().app.view(job, extraId);
    expect(view).toMatchObject({ available: true, blocked: null, customer: { email: "sam@example.com" }, extra: { id: extraId, revision: 2, state: "priced" } });
    expect(view.extra?.message?.subject).toBe("An extra for your job from Lee & Sons (Q-0007)");
    expect(view.extra?.message?.text).not.toMatch(/pay|jobguard/iu);
    expect((await app().app.view(job, "not-an-id")).extra).toBeNull();
  });

  it("withdraws only an extra link it names; the quote link and unknown ids are not touched", async () => {
    const { app: send } = app();
    await expect(send.withdraw(job, { version: "pilot-extra-withdraw.v1", linkId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(h.calls).toEqual([]);
    h.links = [{ linkId, extraId, revision: 2 }];
    expect(await send.withdraw(job, { version: "pilot-extra-withdraw.v1", linkId })).toEqual({ version: "pilot-extra-link-withdrawn.v1", linkId, outcome: "withdrawn" });
    h.withdrawAnswer = "already_ended";
    expect(await send.withdraw(job, { version: "pilot-extra-withdraw.v1", linkId })).toMatchObject({ outcome: "already_ended" });
    expect(h.calls).toEqual([`withdraw:${job}:${linkId}`, `withdraw:${job}:${linkId}`]);
  });
});

describe("outside review P1 (Part 12): the extras send pins what the builder was shown", () => {
  it("the view gives the total with VAT the panel shows", async () => {
    await expect(app().app.view(job, extraId)).resolves.toMatchObject({ extra: { totalPence: 10200 } });
    h.extra = tile(false);
    await expect(app().app.view(job, extraId)).resolves.toMatchObject({ extra: { totalPence: 8500 } });
  });

  it("sends nothing when the saved customer email is not the one shown", async () => {
    const { app: send, mail } = app();
    await expect(send.send(job, { ...command, expectedRecipient: "old@example.com" })).rejects.toMatchObject({ code: "EXTRA_CHANGED" });
    expect(h.calls).not.toContain("issueLink"); expect(mail.deliver).not.toHaveBeenCalled();
  });

  it("sends nothing when the total with VAT is not the one shown, and passes the shown total to the database", async () => {
    const { app: send, mail } = app();
    await expect(send.send(job, { ...command, expectedTotalPence: 8500 })).rejects.toMatchObject({ code: "EXTRA_CHANGED" });
    expect(mail.deliver).not.toHaveBeenCalled();
    await send.send(job, command);
    expect(h.issued.at(-1)).toMatchObject({ expectedTotalPence: 10200 });
  });

  it("outside review A9.2: passes the address the builder confirmed to the database, which checks it under its own lock", async () => {
    const { app: send } = app();
    await send.send(job, command);
    expect(h.issued.at(-1)).toMatchObject({ expectedRecipient: "sam@example.com" });
  });

  it("sends nothing without an accepted quote to take VAT from", async () => {
    h.extra = { ...tile(), vatCharged: null };
    await expect(app().app.send(job, command)).rejects.toMatchObject({ code: "EXTRA_CHANGED" });
  });

  it("a command without the shown address and total is refused", async () => {
    await expect(app().app.send(job, { version: "pilot-extra-send.v1", extraId, revision: 2 })).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
  });

  // Outside review BA12-2: one command id per confirmed send; a send again names the ended link it replaces.
  it("passes the builder's command id and the ended link to the database; without a command id nothing is sent", async () => {
    await app().app.send(job, { ...command, replacesLinkId: endedLink });
    expect(h.issued.at(-1)).toMatchObject({ commandId, replacesLinkId: endedLink });
    await app().app.send(job, command);
    expect(h.issued.at(-1)).toMatchObject({ commandId, replacesLinkId: null });
    const { commandId: _omit, ...bare } = command;
    await expect(app().app.send(job, bare)).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
  });

  it("an old request replayed, a link that ended, or a reused id sends no email", async () => {
    for (const [error, expected] of [["EXTRA_LINK_ALREADY_SENT", null], ["EXTRA_LINK_ENDED", 409], ["COMMAND_CONFLICT", 409]] as const) {
      const mail = email();
      h.issueError = new Error(error);
      const run = app(mail).app.send(job, command);
      if (expected === null) await expect(run).resolves.toMatchObject({ outcome: "already_sent" });
      else { const failure = await run.catch(caught => pilotQuoteSendFailure(caught)); expect(failure).toEqual({ status: 409, code: error }); }
      expect(mail.deliver).not.toHaveBeenCalled();
    }
  });
});

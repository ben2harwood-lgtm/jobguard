import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  mode: "pilot" as string, details: null as unknown, issueError: null as Error | null, executed: [] as unknown[],
  calls: [] as string[], previewRevision: undefined as number | undefined, lastDelivery: null as string | null, adapterResult: null as unknown, withdrawAnswer: "withdrawn" as string | Error,
}));
vi.mock("@jobguard/db", () => ({
  requireV2Features: vi.fn(async () => { if (h.mode !== "pilot") throw new Error("SYNTHETIC_MODE_REQUIRED"); return "pilot"; }),
  customerSigninLink: (reference: string) => `/customer/sign-in#${reference.split(":")[1]!.split("/").slice(0, 3).join("/")}/SECRET`,
  V2PilotQuoteSendRepository: class {
    async sendDetails() { h.calls.push("details"); return h.details; }
    async lastLink() { return { reference: "Q-0007", delivery: h.lastDelivery ?? (h.adapterResult && (h.adapterResult as { kind: string }).kind === "succeeded" ? "sent" : "not_confirmed") }; }
    async issueLink(_context: unknown, input: unknown) { h.calls.push("issueLink"); h.executed.push(input); if (h.issueError) throw h.issueError; return { outboxId: "outbox-1" }; }
    async withdraw(_context: unknown, jobId: string, _digest: string, linkId: string) {
      h.calls.push(`withdraw:${jobId}:${linkId}`); if (h.withdrawAnswer instanceof Error) throw h.withdrawAnswer; return h.withdrawAnswer;
    }
  },
  QuoteDeliveryRepository: class {
    async preview(_c: unknown, _j: string, recipient: string, revision?: number) { h.calls.push(`preview:${recipient}`); h.previewRevision = revision; return { documentId: "doc-1", hash: "h".repeat(64), document: { issuer: { name: "Lee & Sons" }, reference: "Q-0007" } }; }
    async issue(_c: unknown, _j: string, input: { recipient: string }) { h.calls.push(`issue:${input.recipient}`); }
    async execute() { h.calls.push("execute"); }
  },
  ActionExecutor: class {
    constructor(_pool: unknown, private readonly adapters: Map<string, { deliver: (a: unknown, link: string) => Promise<unknown> }>) {}
    async execute() {
      h.calls.push("deliver");
      h.adapterResult = await this.adapters.get("brevo_customer_link")!.deliver({ recipient: "sam@example.com" }, "/customer/sign-in#t/j/c/SECRET");
    }
  },
}));
vi.mock("../practice-access.js", () => ({ PracticeAccess: class { async job() { return { context: { tenantId: "t" }, digest: "d".repeat(64) }; } } }));

const { PilotQuoteSendApplication, pilotQuoteSendFailure } = await import("./pilot-quote-send.application.js");
const job = "5cc8d134-3b1f-41be-91f2-0f5b2a70cb6d";
const command = { version: "pilot-quote-send.v1", commandId: "8f0b2a5c-1d3e-4f6a-9b7c-0d1e2f3a4b5c", expectedRevision: 1, expectedRecipient: "sam@example.com" };
const saved = { customer: { customerId: "c1", name: "Sam Lee", email: "sam@example.com" }, firm: { name: "Lee & Sons", email: "office@lee.example.com" } };
const email = () => ({ deliver: vi.fn(async () => ({ kind: "succeeded" as const, providerReference: "brevo:Q-0007" })) });
const app = (mail: { deliver: ReturnType<typeof vi.fn> } = email(), origin = "https://pilot.completeworkshq.co.uk") =>
  ({ mail, app: new PilotQuoteSendApplication({} as never, "session", { origin, digest: value => `digest:${value}`.padEnd(64, "0"), email: mail as never }) });

const withdrawCommand = { version: "pilot-quote-withdraw.v1", linkId: "0b6f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4" };
beforeEach(() => { Object.assign(h, { previewRevision: undefined, lastDelivery: null, mode: "pilot", details: saved, issueError: null, executed: [], calls: [], adapterResult: null, withdrawAnswer: "withdrawn" }); });

describe("CW-47 pilot quote send, outside review BA11: an old request never sends again", () => {
  it("passes the command and the ended link it replaces to the issuer, and only those", async () => {
    const { app: send } = app();
    await send.send(job, command);
    expect(h.executed.at(-1)).toMatchObject({ commandId: command.commandId, replacesLinkId: null });
    const replaces = "0b6f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4";
    await send.send(job, { ...command, commandId: "1f0b2a5c-1d3e-4f6a-9b7c-0d1e2f3a4b5c", replacesLinkId: replaces });
    expect(h.executed.at(-1)).toMatchObject({ commandId: "1f0b2a5c-1d3e-4f6a-9b7c-0d1e2f3a4b5c", replacesLinkId: replaces });
    await expect(send.send(job, { ...command, replacesLinkId: "not-a-link" })).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
  });

  it("a replayed request after a withdrawal (the issuer answers already sent) emails nobody", async () => {
    h.issueError = new Error("CUSTOMER_LINK_ALREADY_SENT");
    const { app: send, mail } = app();
    await expect(send.send(job, command)).resolves.toMatchObject({ outcome: "already_sent" });
    expect(h.calls).not.toContain("deliver");
    expect(mail.deliver).not.toHaveBeenCalled();
  });

  it("a first send for a version whose link ended is refused, with nothing emailed, until the builder sends a new link", async () => {
    h.issueError = new Error("CUSTOMER_LINK_ENDED");
    const { app: send, mail } = app();
    const failure = await send.send(job, command).catch(error => error);
    expect(failure).toMatchObject({ code: "CUSTOMER_LINK_ENDED" });
    expect(pilotQuoteSendFailure(failure)).toEqual({ status: 409, code: "CUSTOMER_LINK_ENDED" });
    expect(mail.deliver).not.toHaveBeenCalled();
    h.issueError = new Error("QUOTE_CHANGED");
    expect(pilotQuoteSendFailure(await send.send(job, { ...command, replacesLinkId: "0b6f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4" }).catch(error => error)))
      .toEqual({ status: 409, code: "QUOTE_CHANGED" });
    expect(mail.deliver).not.toHaveBeenCalled();
  });

  it("outside review BE1: the same command id for a different send is refused, with nothing emailed", async () => {
    h.issueError = new Error("COMMAND_CONFLICT");
    const { app: send, mail } = app();
    expect(pilotQuoteSendFailure(await send.send(job, command).catch(error => error))).toEqual({ status: 409, code: "COMMAND_CONFLICT" });
    expect(mail.deliver).not.toHaveBeenCalled();
  });
});

describe("CW-47 pilot quote send", () => {
  it("refuses outside the V2 pilot before reading anything or sending", async () => {
    h.mode = "rehearsal";
    const { app: send, mail } = app();
    await expect(send.view(job)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    await expect(send.send(job, command)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    await expect(send.withdraw(job, withdrawCommand)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    expect(h.calls).toEqual([]);
    expect(mail.deliver).not.toHaveBeenCalled();
  });

  it("sends once to the job's SAVED customer email, never to an address from the page", async () => {
    const { app: send, mail } = app();
    await expect(send.send(job, { ...command, recipient: "someone@else.example.com" })).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
    const result = await send.send(job, command);
    expect(result).toMatchObject({ outcome: "sent", to: "sam@example.com" });
    expect(h.calls).toEqual(["details", "preview:sam@example.com", "issue:sam@example.com", "execute", "issueLink", "deliver"]);
    expect(mail.deliver).toHaveBeenCalledTimes(1);
    expect(mail.deliver).toHaveBeenCalledWith(expect.objectContaining({ to: "sam@example.com", customerName: "Sam Lee", firmName: "Lee & Sons",
      replyTo: "office@lee.example.com", reference: "Q-0007", link: "https://pilot.completeworkshq.co.uk/customer/sign-in#t/j/c/SECRET" }));
    expect(h.executed[0]).toMatchObject({ jobId: job, customerId: "c1", reference: expect.stringMatching(/^customer-quote-signin-reference\.v1:t\/[^/]+\/c1\/doc-1\//u) });
  });

  it("a repeat tap or retry finds the live link and sends nothing", async () => {
    h.issueError = new Error("CUSTOMER_LINK_ALREADY_SENT");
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
    h.details = { ...saved, customer: { ...saved.customer, email: null } };
    await expect(app().app.send(job, command)).rejects.toMatchObject({ code: "CUSTOMER_EMAIL_REQUIRED" });
    h.details = { ...saved, customer: { ...saved.customer, email: "customer@jobguard-v2.invalid" } };
    await expect(app().app.send(job, command)).rejects.toMatchObject({ code: "CUSTOMER_EMAIL_REQUIRED" });
    h.details = { ...saved, firm: { name: "Lee & Sons", email: "builder@example.invalid" } };
    await expect(app().app.send(job, command)).rejects.toMatchObject({ code: "FIRM_DETAILS_REQUIRED" });
    h.details = saved;
    await expect(app(email(), "http://127.0.0.1:3400").app.send(job, command)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    expect(h.calls.filter(call => call.startsWith("preview"))).toEqual([]);
  });

  it("shows the Send screen the exact email, with the saved recipient and no payment wording", async () => {
    const view = await app().app.view(job);
    expect(view).toMatchObject({ available: true, blocked: null, customer: { name: "Sam Lee", email: "sam@example.com" }, firm: { replyTo: "office@lee.example.com" } });
    expect(view.message?.senderName).toBe("Lee & Sons via Complete Works");
    expect(view.message?.text).not.toMatch(/pay|jobguard/iu);
    h.details = { ...saved, customer: { ...saved.customer, email: null } };
    await expect(app().app.view(job)).resolves.toMatchObject({ available: false, blocked: "CUSTOMER_EMAIL_REQUIRED", message: null });
  });

  it("maps failures to a closed list", () => {
    expect(pilotQuoteSendFailure(new Error("SYNTHETIC_MODE_REQUIRED"))).toEqual({ status: 403, code: "PILOT_SEND_UNAVAILABLE" });
    expect(pilotQuoteSendFailure(Object.assign(new Error("Pilot email is not configured"), { code: "PILOT_SEND_UNAVAILABLE" }))).toEqual({ status: 403, code: "PILOT_SEND_UNAVAILABLE" });
    expect(pilotQuoteSendFailure(Object.assign(new Error("permission denied"), { code: "42501" }))).toEqual({ status: 503, code: "PILOT_SEND_FAILED" });
    expect(pilotQuoteSendFailure(new Error("QUOTE_CHANGED"))).toEqual({ status: 409, code: "QUOTE_CHANGED" });
    expect(pilotQuoteSendFailure(Object.assign(new Error("QUOTE_VAT_REGISTRATION_NEEDED"), { code: "QUOTE_VAT_REGISTRATION_NEEDED" }))).toEqual({ status: 409, code: "QUOTE_VAT_REGISTRATION_NEEDED" });
    expect(pilotQuoteSendFailure(new Error("QUOTE_VAT_MODE_CHANGED"))).toEqual({ status: 409, code: "QUOTE_VAT_MODE_CHANGED" });
  });

  it("withdraws only the link it names; a late retry on an ended link changes nothing and says so", async () => {
    const { app: send } = app();
    await expect(send.withdraw(job, {})).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
    await expect(send.withdraw(job, { ...withdrawCommand, linkId: "every" })).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
    expect(h.calls).toEqual([]);
    expect(await send.withdraw(job, withdrawCommand)).toEqual({ version: "pilot-quote-link-withdrawn.v2", linkId: withdrawCommand.linkId, outcome: "withdrawn" });
    h.withdrawAnswer = "already_ended";
    expect(await send.withdraw(job, withdrawCommand)).toMatchObject({ outcome: "already_ended" });
    expect(h.calls).toEqual([`withdraw:${job}:${withdrawCommand.linkId}`, `withdraw:${job}:${withdrawCommand.linkId}`]);
    h.withdrawAnswer = new Error("CUSTOMER_LINK_NOT_FOUND");
    const failure = await send.withdraw(job, withdrawCommand).catch(error => pilotQuoteSendFailure(error));
    expect(failure).toEqual({ status: 404, code: "NOT_FOUND" });
  });
});

describe("outside review P1 (Part 10): the send pins what the builder was shown", () => {
  it("the view names the saved quote version the Send panel describes", async () => {
    h.details = { ...saved, quoteRevision: 4 };
    await expect(app().app.view(job)).resolves.toMatchObject({ quoteRevision: 4 });
  });

  it("sends exactly the revision the panel showed, not whatever is newest", async () => {
    await app().app.send(job, { ...command, expectedRevision: 3 });
    expect(h.previewRevision).toBe(3);
  });

  it("refuses QUOTE_CHANGED, before any send, when the saved customer email is not the one the panel showed", async () => {
    const { app: send, mail } = app();
    await expect(send.send(job, { ...command, expectedRecipient: "old@example.com" })).rejects.toThrow("QUOTE_CHANGED");
    expect(pilotQuoteSendFailure(new Error("QUOTE_CHANGED"))).toEqual({ status: 409, code: "QUOTE_CHANGED" });
    expect(h.calls).toEqual(["details"]);
    expect(mail.deliver).not.toHaveBeenCalled();
  });

  it("a command without the recipient it was shown is refused", async () => {
    const { expectedRecipient: _dropped, ...bare } = command;
    await expect(app().app.send(job, bare)).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
  });

  it("P2: a repeat tap on a link whose email was never confirmed says so, not 'already sent'", async () => {
    h.issueError = new Error("CUSTOMER_LINK_ALREADY_SENT"); h.lastDelivery = "not_confirmed";
    await expect(app().app.send(job, command)).resolves.toMatchObject({ outcome: "already_sent", confirmed: false });
    h.lastDelivery = "sent";
    await expect(app().app.send(job, command)).resolves.toMatchObject({ outcome: "already_sent", confirmed: true });
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  mode: "pilot" as string, details: null as unknown, issueError: null as Error | null, executed: [] as unknown[],
  calls: [] as string[], adapterResult: null as unknown,
}));
vi.mock("@jobguard/db", () => ({
  requireV2Features: vi.fn(async () => { if (h.mode !== "pilot") throw new Error("SYNTHETIC_MODE_REQUIRED"); return "pilot"; }),
  customerSigninLink: (reference: string) => `/customer/sign-in#${reference.split(":")[1]!.split("/").slice(0, 3).join("/")}/SECRET`,
  V2PilotQuoteSendRepository: class {
    async sendDetails() { h.calls.push("details"); return h.details; }
    async lastLink() { return { reference: "Q-0007", delivery: h.adapterResult && (h.adapterResult as { kind: string }).kind === "succeeded" ? "sent" : "not_confirmed" }; }
    async issueLink(_context: unknown, input: unknown) { h.calls.push("issueLink"); h.executed.push(input); if (h.issueError) throw h.issueError; return { outboxId: "outbox-1" }; }
    async withdraw() { h.calls.push("withdraw"); return 1; }
  },
  QuoteDeliveryRepository: class {
    async preview(_c: unknown, _j: string, recipient: string) { h.calls.push(`preview:${recipient}`); return { documentId: "doc-1", hash: "h".repeat(64), document: { issuer: { name: "Lee & Sons" }, reference: "Q-0007" } }; }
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
const command = { version: "pilot-quote-send.v1", commandId: "8f0b2a5c-1d3e-4f6a-9b7c-0d1e2f3a4b5c", expectedRevision: 1 };
const saved = { customer: { customerId: "c1", name: "Sam Lee", email: "sam@example.com" }, firm: { name: "Lee & Sons", email: "office@lee.example.com" } };
const email = () => ({ deliver: vi.fn(async () => ({ kind: "succeeded" as const, providerReference: "brevo:Q-0007" })) });
const app = (mail: { deliver: ReturnType<typeof vi.fn> } = email(), origin = "https://pilot.completeworkshq.co.uk") =>
  ({ mail, app: new PilotQuoteSendApplication({} as never, "session", { origin, digest: value => `digest:${value}`.padEnd(64, "0"), email: mail as never }) });

beforeEach(() => { Object.assign(h, { mode: "pilot", details: saved, issueError: null, executed: [], calls: [], adapterResult: null }); });

describe("CW-47 pilot quote send", () => {
  it("refuses outside the V2 pilot before reading anything or sending", async () => {
    h.mode = "rehearsal";
    const { app: send, mail } = app();
    await expect(send.view(job)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    await expect(send.send(job, command)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    await expect(send.withdraw(job)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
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
  });
});

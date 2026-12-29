import { beforeEach, describe, expect, it, vi } from "vitest";

const commandId = "7a1c2e3f-4b5d-4e6f-8a9b-0c1d2e3f4a5b", linkId = "0b6f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4";
const h = vi.hoisted(() => ({
  mode: "pilot" as string, details: null as unknown, update: null as unknown, issueError: null as Error | null, issued: [] as unknown[],
  calls: [] as string[], last: null as unknown, withdrawAnswer: "withdrawn" as string | Error,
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
  V2PilotFridaySendRepository: class {
    async sentUpdate(_context: unknown, _jobId: string, id: string) { h.calls.push(`update:${id}`); return h.update; }
    async lastLink() { return h.last; }
    async issueLink(_context: unknown, input: unknown) { h.calls.push("issueLink"); h.issued.push(input); if (h.issueError) throw h.issueError; return { outboxId: "outbox-1" }; }
  },
  ActionExecutor: class {
    constructor(_pool: unknown, private readonly adapters: Map<string, { deliver: (a: unknown, link: string) => Promise<{ kind: string }> }>) {}
    async execute() {
      h.calls.push("deliver");
      const result = await this.adapters.get("brevo_customer_link")!.deliver({ recipient: "sam@example.com" }, "/customer/sign-in#t/j/c/SECRET");
      h.last = { linkId, commandId, week: "2026-12-21", delivery: result.kind === "succeeded" ? "sent" : "not_confirmed" };
    }
  },
}));
vi.mock("../practice-access.js", () => ({ PracticeAccess: class { async job() { return { context: { tenantId: "t" }, digest: "d".repeat(64) }; } } }));

const { PilotFridaySendApplication, fridayReference } = await import("./pilot-friday-send.application.js");
const { pilotQuoteSendFailure } = await import("./pilot-quote-send.application.js");
const job = "5cc8d134-3b1f-41be-91f2-0f5b2a70cb6d";
const command = { version: "pilot-friday-link.v1", commandId, expectedRecipient: "sam@example.com" };
const newSend = "5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", endedLink = "6b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e";
const saved = { customer: { customerId: "c1", name: "Sam Lee", email: "sam@example.com" }, firm: { name: "Lee & Sons", email: "office@lee.example.com" } };
const email = () => ({ deliver: vi.fn(async () => ({ kind: "succeeded" as const, providerReference: "brevo:friday" })) });
const app = (mail: { deliver: ReturnType<typeof vi.fn> } = email(), origin = "https://pilot.completeworkshq.co.uk") =>
  ({ mail, app: new PilotFridaySendApplication({} as never, "session", { origin, digest: value => `digest:${value}`.padEnd(64, "0"), email: mail as never }) });
beforeEach(() => { Object.assign(h, { mode: "pilot", details: saved, update: { week: "2026-12-21", recipient: "sam@example.com" },
  issueError: null, issued: [], calls: [], last: null, withdrawAnswer: "withdrawn" }); });

describe("CW-47 pilot Friday update send", () => {
  it("refuses outside the V2 pilot before reading anything or sending", async () => {
    h.mode = "rehearsal";
    const { app: send, mail } = app();
    await expect(send.view(job, "2026-12-21")).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    await expect(send.send(job, command)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    await expect(send.withdraw(job, { version: "pilot-friday-withdraw.v1", linkId })).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    expect(h.calls).toEqual([]);
    expect(mail.deliver).not.toHaveBeenCalled();
  });

  it("emails the job's SAVED customer one link to the update just sent, never to an address from the page", async () => {
    const { app: send, mail } = app();
    await expect(send.send(job, { ...command, recipient: "someone@else.example.com" })).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
    await expect(send.send(job, command)).resolves.toMatchObject({ outcome: "sent", to: "sam@example.com", lastLink: { linkId } });
    expect(h.calls).toEqual(["details", `update:${commandId}`, "issueLink", "deliver"]);
    expect(mail.deliver).toHaveBeenCalledTimes(1);
    expect(mail.deliver).toHaveBeenCalledWith(expect.objectContaining({ category: "friday_link", to: "sam@example.com", customerName: "Sam Lee",
      firmName: "Lee & Sons", replyTo: "office@lee.example.com", reference: "week of 21 December 2026",
      link: "https://pilot.completeworkshq.co.uk/customer/sign-in#t/j/c/SECRET/friday" }));
    expect(h.issued[0]).toMatchObject({ jobId: job, customerId: "c1", commandId, expectedRecipient: "sam@example.com", sendId: commandId, replacesLinkId: null,
      reference: expect.stringMatching(new RegExp(`^customer-friday-signin-reference\\.v1:t/[^/]+/c1/${commandId}/[A-Za-z0-9_-]{43}$`, "u")) });
  });

  it("sends nothing for an update that wasn't sent, or was sent to another address", async () => {
    const { app: send, mail } = app();
    h.update = null;
    await expect(send.send(job, command)).rejects.toMatchObject({ code: "FRIDAY_CHANGED" });
    h.update = { week: "2026-12-21", recipient: "customer@jobguard-v2.invalid" };
    await expect(send.send(job, command)).rejects.toMatchObject({ code: "FRIDAY_CHANGED" });
    h.update = { week: "2026-12-21", recipient: "sam@example.com" }; h.issueError = new Error("FRIDAY_CHANGED");
    await expect(send.send(job, command)).rejects.toMatchObject({ code: "FRIDAY_CHANGED" });
    expect(mail.deliver).not.toHaveBeenCalled();
    expect(pilotQuoteSendFailure(new Error("FRIDAY_CHANGED"))).toEqual({ status: 409, code: "FRIDAY_CHANGED" });
  });

  it("a repeat tap or retry finds the live link and sends nothing", async () => {
    h.issueError = new Error("FRIDAY_LINK_ALREADY_SENT");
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
    expect((await app().app.view(job, "2026-12-21")).blocked).toBe("CUSTOMER_EMAIL_REQUIRED");
    h.details = { ...saved, firm: { name: "Lee & Sons", email: "builder@example.invalid" } };
    await expect(app().app.send(job, command)).rejects.toMatchObject({ code: "FIRM_DETAILS_REQUIRED" });
    h.details = saved;
    await expect(app(email(), "http://127.0.0.1:3400").app.send(job, command)).rejects.toMatchObject({ code: "PILOT_SEND_UNAVAILABLE" });
    expect(h.calls).not.toContain("issueLink");
  });

  it("shows the exact email before the tap: the week, no update text, no payment wording", async () => {
    const view = await app().app.view(job, "2026-12-21");
    expect(view).toMatchObject({ available: true, blocked: null, customer: { email: "sam@example.com" }, lastLink: null });
    expect(view.message?.subject).toBe("Your Friday update from Lee & Sons (week of 21 December 2026)");
    expect(view.message?.text).not.toMatch(/pay|jobguard|£/iu);
    expect(fridayReference("2027-01-04")).toBe("week of 4 January 2027");
  });

  it("withdraws only the newest link it names", async () => {
    h.last = { linkId, commandId, week: "2026-12-21", delivery: "sent" };
    await expect(app().app.withdraw(job, { version: "pilot-friday-withdraw.v1", linkId: "11111111-2222-4333-8444-555555555555" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(app().app.withdraw(job, { version: "pilot-friday-withdraw.v1", linkId })).resolves.toMatchObject({ outcome: "withdrawn", linkId });
    expect(h.calls).toEqual([`withdraw:${job}:${linkId}`]);
    h.withdrawAnswer = new Error("CUSTOMER_LINK_NOT_FOUND");
    await expect(app().app.withdraw(job, { version: "pilot-friday-withdraw.v1", linkId })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

it("outside review P2: a repeat on a link whose email was never confirmed says so, not 'already emailed'", async () => {
  h.issueError = new Error("FRIDAY_LINK_ALREADY_SENT");
  h.last = { linkId, commandId, week: "2026-12-21", delivery: "not_confirmed" };
  await expect(app().app.send(job, command)).resolves.toMatchObject({ outcome: "already_sent", confirmed: false });
  h.last = { linkId, commandId, week: "2026-12-21", delivery: "sent" };
  await expect(app().app.send(job, command)).resolves.toMatchObject({ outcome: "already_sent", confirmed: true });
});

// Outside review BA13: the confirmed address travels with the send; a new link is its own send naming the ended link.
it("outside review BA13-1: an address changed after the panel opened sends nothing", async () => {
  const { app: send, mail } = app();
  await expect(send.send(job, { ...command, expectedRecipient: "old@example.com" })).rejects.toMatchObject({ code: "FRIDAY_CHANGED" });
  const { expectedRecipient: _omit, ...bare } = command;
  await expect(send.send(job, bare)).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
  expect(h.calls).not.toContain("issueLink"); expect(mail.deliver).not.toHaveBeenCalled();
  // Any case: the database compares the same address under its own lock.
  await send.send(job, { ...command, expectedRecipient: "Sam@Example.com" });
  expect(h.issued.at(-1)).toMatchObject({ expectedRecipient: "Sam@Example.com" });
});

it("outside review BA13-2: a new link carries its own send id and the ended link; replays and ended links send no email", async () => {
  await app().app.send(job, { ...command, sendId: newSend, replacesLinkId: endedLink });
  expect(h.issued.at(-1)).toMatchObject({ commandId, sendId: newSend, replacesLinkId: endedLink });
  await expect(app().app.send(job, { ...command, replacesLinkId: endedLink })).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
  await expect(app().app.send(job, { ...command, sendId: commandId, replacesLinkId: endedLink })).rejects.toMatchObject({ code: "INVALID_PILOT_SEND" });
  for (const [error, expected] of [["FRIDAY_LINK_ALREADY_SENT", null], ["FRIDAY_LINK_ENDED", 409], ["COMMAND_CONFLICT", 409]] as const) {
    const mail = email();
    h.issueError = new Error(error);
    const run = app(mail).app.send(job, command);
    if (expected === null) await expect(run).resolves.toMatchObject({ outcome: "already_sent" });
    else expect(await run.catch(caught => pilotQuoteSendFailure(caught))).toEqual({ status: 409, code: error });
    expect(mail.deliver).not.toHaveBeenCalled();
  }
});

it("outside review BA13-1: the update's own Send may carry the confirmed address (required in the pilot by the repository)", async () => {
  const { fridayCommandV1 } = await vi.importActual<typeof import("@jobguard/db")>("@jobguard/db");
  const base = { schema: "friday-command.v1", week: "2026-12-21", commandId, expectedVersion: 1, clientCreatedAt: "2026-12-22T10:00:00Z" };
  const hash = "c".repeat(64);
  expect(fridayCommandV1.safeParse({ ...base, action: "send", contentHash: hash, expectedRecipient: "sam@example.com" }).success).toBe(true);
  expect(fridayCommandV1.safeParse({ ...base, action: "send", contentHash: hash }).success).toBe(true);
  expect(fridayCommandV1.safeParse({ ...base, action: "prepare", expectedRecipient: "sam@example.com" }).success).toBe(false);
  expect(fridayCommandV1.safeParse({ ...base, action: "send", contentHash: hash, expectedRecipient: "x".repeat(321) }).success).toBe(false);
});

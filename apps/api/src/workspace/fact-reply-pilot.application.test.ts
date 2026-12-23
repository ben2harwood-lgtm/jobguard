import { FactReminderRepository, FactReplyRepository } from "@jobguard/db";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PracticeAccess } from "../practice-access.js";
import { FactReminderApplication } from "./fact-reminder.application.js";
import { FactReplyApplication } from "./fact-reply.application.js";

// CW-46 run area (planner 21 Dec): in the V2 pilot the builder's own side of open questions works (read, record the
// answer themselves), but nothing that emails a customer does: reply requests, reminders and the customer's link.
const job = "00000000-0000-4000-8000-0000000000aa", fact = "00000000-0000-4000-8000-0000000000ab";
const command = (action: string) => ({ version: "v2-fact-reply-command.v1", action, commandId: "00000000-0000-4000-8000-0000000000ac",
  factId: fact, expectedFactVersion: 1 }) as never;

describe("open questions in the V2 pilot", () => {
  beforeEach(() => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    vi.spyOn(PracticeAccess.prototype, "job").mockResolvedValue({ context: { tenantId: "t" } } as never);
    vi.spyOn(FactReplyRepository.prototype, "read").mockResolvedValue({ facts: [] } as never);
    vi.spyOn(FactReplyRepository.prototype, "command").mockResolvedValue({ replayed: false } as never);
    vi.spyOn(FactReplyRepository.prototype, "open").mockResolvedValue({} as never);
    vi.spyOn(FactReminderRepository.prototype, "read").mockResolvedValue({ rows: [] } as never);
    vi.spyOn(FactReminderRepository.prototype, "run").mockResolvedValue({} as never);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("reads and takes the builder's own answer", async () => {
    const replies = new FactReplyApplication({} as Pool, "session");
    await expect(replies.read(job)).resolves.toEqual({ facts: [] });
    await replies.command(job, command("paste"));
    expect(FactReplyRepository.prototype.command).toHaveBeenCalledTimes(1);
    await expect(new FactReminderApplication({} as Pool, "session").read(job)).resolves.toEqual({ rows: [] });
  });
  it("refuses a reply request and a reminder run before anything is written", async () => {
    await expect(new FactReplyApplication({} as Pool, "session").command(job, command("request")))
      .rejects.toMatchObject({ code: "REPLY_SENDING_OFF" });
    await expect(new FactReminderApplication({} as Pool, "session").run(job, { version: "v2-fact-reminder-command.v1",
      commandId: "00000000-0000-4000-8000-0000000000ad" } as never)).rejects.toMatchObject({ code: "REMINDER_SENDING_OFF" });
    expect(FactReplyRepository.prototype.command).not.toHaveBeenCalled();
    expect(FactReminderRepository.prototype.run).not.toHaveBeenCalled();
  });
  it("keeps the customer's reply link closed", async () => {
    await expect(new FactReplyApplication({} as Pool).open("token")).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    expect(FactReplyRepository.prototype.open).not.toHaveBeenCalled();
  });
  it("sends in rehearsal as before", async () => {
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    await new FactReplyApplication({} as Pool, "session").command(job, command("request"));
    await new FactReminderApplication({} as Pool, "session").run(job, {} as never);
    expect(FactReplyRepository.prototype.command).toHaveBeenCalledTimes(1);
    expect(FactReminderRepository.prototype.run).toHaveBeenCalledTimes(1);
  });
  it("stays closed outside the local V2 stack", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "");
    await expect(new FactReplyApplication({} as Pool, "session").read(job)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    await expect(new FactReminderApplication({} as Pool, "session").read(job)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
  });
});

import { TaskProgressRepository } from "@jobguard/db";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PracticeAccess } from "../practice-access.js";
import { TaskProgressApplication, taskProgressCommandV1 } from "./task-progress.application.js";

const job = "00000000-0000-4000-8000-0000000000aa";
const context = { tenantId: "00000000-0000-4000-8000-0000000000ee" };
const command = { version: "v2-task-progress-command.v1", commandId: "00000000-0000-4000-8000-0000000000c1",
  quoteRevisionId: "00000000-0000-4000-8000-0000000000ab", scopeItemId: "00000000-0000-4000-8000-000000000001",
  taskKey: "tiling-prepare", expectedVersion: 0, kind: "done", note: "" } as const;

describe("V2-F1 task progress application (fake repository)", () => {
  beforeEach(() => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.spyOn(PracticeAccess.prototype, "job").mockResolvedValue({ context } as never);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each([null, "locked", "invoiced"] as const)("reads a versioned progress view with closed reason %s", async closedReason => {
    vi.spyOn(TaskProgressRepository.prototype, "view").mockResolvedValue({ progress: [], closedReason });
    await expect(new TaskProgressApplication({} as Pool, "session").read(job))
      .resolves.toEqual({ version: "v2-task-progress-view.v1", jobId: job, progress: [], closedReason });
  });
  it("records with the session's own credential, and needs a session", async () => {
    const record = vi.spyOn(TaskProgressRepository.prototype, "record").mockResolvedValue({} as never);
    await new TaskProgressApplication({} as Pool, "session").record(job, command);
    expect(record).toHaveBeenCalledWith(context, job, "session", command);
    await expect(new TaskProgressApplication({} as Pool).record(job, command)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });
  it("is local V2 only", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
    await expect(new TaskProgressApplication({} as Pool, "session").read(job)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
  });
  it("needs a reason for Blocked and Changed, and takes none of the old brief-bound fields", () => {
    expect(taskProgressCommandV1.safeParse(command).success).toBe(true);
    expect(taskProgressCommandV1.safeParse({ ...command, kind: "blocked" }).success).toBe(false);
    expect(taskProgressCommandV1.safeParse({ ...command, kind: "changed", note: "  " }).success).toBe(false);
    expect(taskProgressCommandV1.safeParse({ ...command, kind: "blocked", note: "No filler" }).success).toBe(true);
    expect(taskProgressCommandV1.safeParse({ ...command, briefVersion: 2 }).success).toBe(false);
    expect(taskProgressCommandV1.safeParse({ ...command, kind: "proof" }).success).toBe(false);
    expect(taskProgressCommandV1.safeParse({ ...command, expectedVersion: -1 }).success).toBe(false);
  });
});

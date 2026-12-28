import { describe, expect, it } from "vitest";
import { taskProgressCommandV1 } from "@jobguard/db";
import { isProgressView, latestByTask, progressCommand, reconcile } from "./task-progress";

const jobId = "00000000-0000-4000-8000-000000000001";
const scopeItemId = "00000000-0000-4000-8000-000000000010";
const row = (version: number, kind: string, taskKey = "tile") =>
  ({ commandId: `c${version}${taskKey}`, scopeItemId, taskKey, version, kind, note: kind === "done" ? "" : "Why" });
const view = { version: "v2-task-progress-view.v1", jobId, progress: [row(1, "done"), row(2, "blocked")] };

describe("V2-F1 Progress on site card", () => {
  it("shows only a versioned progress view for the job asked about", () => {
    expect(isProgressView(view, jobId)).toBe(true);
    expect(isProgressView(view, scopeItemId)).toBe(false);
    expect(isProgressView({ ...view, version: "v2-task-progress-view.v0" }, jobId)).toBe(false);
    expect(isProgressView({ ...view, progress: [row(1, "proof")] }, jobId)).toBe(false);
    expect(isProgressView({ ...view, progress: [{ ...row(1, "done"), version: "1" }] }, jobId)).toBe(false);
    expect(isProgressView(null, jobId)).toBe(false);
  });
  it("keeps the latest row per task, whatever order the rows come in", () => {
    const latest = latestByTask([row(2, "blocked"), row(1, "done"), row(1, "changed", "grout")] as never);
    expect(latest.get(`${scopeItemId}/tile`)).toMatchObject({ version: 2, kind: "blocked" });
    expect(latest.get(`${scopeItemId}/grout`)).toMatchObject({ version: 1, kind: "changed" });
    expect(latest.size).toBe(2);
  });

  // H1 TP-03 (#1286 desktop Codex P2): a lost Blocked/Changed reply, then a retry, must not record twice.
  const base = { quoteRevisionId: "rev-1", expectedVersion: 2 };
  const intent = { scopeItemId, taskKey: "tile", kind: "blocked" as const, note: "No grout on site" };
  it("a retry of the same press resends the first command, though the list has been read again since", () => {
    const first = progressCommand(null, base, intent);
    expect(first).toMatchObject({ version: "v2-task-progress-command.v1", quoteRevisionId: "rev-1", expectedVersion: 2,
      scopeItemId, taskKey: "tile", kind: "blocked", note: "No grout on site" });
    // The reply was lost; the refresh shows the row it saved, so the list now expects version 3 and a newer revision.
    const retry = progressCommand(first, { quoteRevisionId: "rev-2", expectedVersion: 3 }, { ...intent, note: " No grout on site " });
    expect(retry).toEqual(first);
    // A different press is a new command.
    const other = progressCommand(first, { quoteRevisionId: "rev-2", expectedVersion: 3 }, { ...intent, kind: "changed" });
    expect(other.commandId).not.toBe(first.commandId);
    expect(other).toMatchObject({ quoteRevisionId: "rev-2", expectedVersion: 3, kind: "changed" });
  });
  // #1554 desktop Codex P1: the form passes its whole open state (with its UI-only id) as the base. The command must carry
  // only the server's fields, or the strict schema refuses it with a 400 and nothing is recorded.
  it("builds a command from the form's open state that the server's strict schema accepts", () => {
    const open = { id: `${scopeItemId}/tile`, kind: "blocked" as const, quoteRevisionId: "5b3c2f10-6d4e-4a8b-9c1d-2e3f4a5b6c7d", expectedVersion: 2 };
    const command = progressCommand(null, open, intent);
    expect(Object.keys(command).sort()).toEqual(["commandId", "expectedVersion", "kind", "note", "quoteRevisionId", "scopeItemId", "taskKey", "version"]);
    expect(taskProgressCommandV1.safeParse(JSON.parse(JSON.stringify(command))).success).toBe(true);
  });
  it("keeps the pending command until a read shows it saved, or the server refuses it", () => {
    const first = progressCommand(null, base, intent);
    expect(reconcile(first, [row(1, "done"), row(2, "blocked")] as never)).toBe(first);
    expect(reconcile(first, [row(1, "done"), { ...row(3, "blocked"), commandId: first.commandId }] as never)).toBeNull();
    expect(reconcile(null, [] as never)).toBeNull();
  });
});

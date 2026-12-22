import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { v2ProofRequestHash } from "./v2-proof.application.js";

const jobId = "18000000-0000-4000-8000-000000000001";
// The request hash every V2 proof command was recorded with before PILOT-PROOF.
const before = (command: Record<string, unknown>) =>
  createHash("sha256").update(JSON.stringify({ jobId, ...command }, Object.keys({ jobId, ...command }).sort())).digest("hex");

describe("PILOT-PROOF V2 proof request hash", () => {
  it("is unchanged for every command recorded before PILOT-PROOF, so their retries still replay", () => {
    for (const command of [
      { version: "practice-proof-command.v1", action: "complete", commandId: "c1", scopeItemId: "s1", evidenceId: "e1" },
      { version: "practice-proof-command.v1", action: "finalize", commandId: "c2", uploadId: "u1" },
      { version: "practice-proof-command.v1", action: "select_generated", commandId: "c3", scopeItemId: "s1", fixture: "completion-photo" },
    ]) expect(v2ProofRequestHash(jobId, command)).toBe(before(command));
  });
  it("names an upload by its digest, never its bytes, and still binds the job", () => {
    const upload = { version: "practice-proof-command.v1", action: "upload_original", commandId: "c4", sha256: "a".repeat(64), bytesBase64: undefined };
    const { bytesBase64: _bytes, ...named } = upload;
    expect(v2ProofRequestHash(jobId, upload)).toBe(before(named));
    expect(v2ProofRequestHash("18000000-0000-4000-8000-000000000002", upload)).not.toBe(v2ProofRequestHash(jobId, upload));
  });
});

describe("PILOT-PROOF electrical answer: one audit event per command", () => {
  it("takes the routine's command lock before deciding whether this press is a repeat", () => {
    const source = readFileSync(new URL("./v2-proof.application.ts", import.meta.url), "utf8");
    const answer = source.slice(source.indexOf("private async answer("));
    const lock = answer.indexOf("pg_advisory_xact_lock(hashtextextended('watchdog-command-id:'");
    const repeat = answer.indexOf("FROM app.v2_proof_statement_answer");
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(repeat);
  });
});

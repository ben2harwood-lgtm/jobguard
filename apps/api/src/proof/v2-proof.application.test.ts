import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generatePracticePng, ProofApplicationError, proofNotStarted } from "./proof.application.js";
import { pilotExample, V2PilotProofError, v2ProofRequestHash } from "./v2-proof.application.js";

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

// Outside review A7.2: the generated example pictures are never a pilot builder's proof, however they arrive.
describe("PILOT-PROOF: the example pictures are refused in pilot", () => {
  const examples = (["completion-photo", "j3-drainage-photo", "electrical-certificate"] as const)
    .map(fixture => createHash("sha256").update(generatePracticePng(fixture)).digest("hex"));
  afterEach(() => vi.unstubAllEnvs());
  it("recognises every example by its digest in pilot only, and never a builder's own photo", () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    for (const digest of examples) { expect(pilotExample(digest)).toBe(true); expect(pilotExample(` ${digest} `)).toBe(true); }
    expect(pilotExample(createHash("sha256").update("a builder's own photo").digest("hex"))).toBe(false);
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    for (const digest of examples) expect(pilotExample(digest)).toBe(false);
  });
  it("checks at upload, finalise and completion, each before it writes", () => {
    const source = readFileSync(new URL("./v2-proof.application.ts", import.meta.url), "utf8");
    const at = (from: string, write: string) => {
      const part = source.slice(source.indexOf(from));
      const check = part.indexOf('pilotExample('), written = part.indexOf(write);
      expect(check, from).toBeGreaterThan(0);
      expect(check, from).toBeLessThan(written);
    };
    at('if (command.action === "upload_original") {', "this.evidence.beginUpload(");
    at('if (command.action === "finalize") {', "this.evidence.finalize(");
    at("a fresh completion checks the immutable original's own digest", "this.commands.complete(");
  });
  it("refuses in the builder's words, with its own code", () => {
    const error = new V2PilotProofError("V2_PROOF_FILE_EXAMPLE");
    expect(error.message).toBe("This is the example picture, not a photo of this job. Take a photo of the real work instead.");
    expect(error.message).not.toMatch(/practice|pilot|JobGuard|generated/iu);
  });
});

// Outside review B1.2: "no proof record yet" is its own answer on the read route; every other caller still sees NOT_FOUND.
describe("PILOT-PROOF: a proof record that doesn't exist yet", () => {
  it("is a NOT_FOUND to every caller, marked so only the read route can say 'not yet'", () => {
    const error = proofNotStarted();
    expect(error).toBeInstanceOf(ProofApplicationError);
    expect(error.code).toBe("NOT_FOUND");
    expect(error.notStarted).toBe(true);
    expect((new ProofApplicationError("NOT_FOUND") as { notStarted?: unknown }).notStarted).toBeUndefined();
  });
  it("is raised only after the job's access check, for the job row and the confirmed scope", () => {
    const source = readFileSync(new URL("./v2-proof.application.ts", import.meta.url), "utf8");
    const project = source.slice(source.indexOf("private async project("), source.indexOf("private async execute("));
    expect(project.match(/throw proofNotStarted\(\)/gu)?.length).toBe(2);
    const route = readFileSync(new URL("../../../web/app/api/jobs/[id]/proof/route.ts", import.meta.url), "utf8");
    const get = route.slice(route.indexOf("export async function GET"), route.indexOf("export async function POST"));
    // The body stays NOT_FOUND for every caller; only the header marks "not started".
    expect(get).toContain('notStarted===true)return NextResponse.json({code:"NOT_FOUND"},{status:404,headers:{"Cache-Control":"no-store","X-Proof-Not-Started":"1"}})');
    expect(route.slice(route.indexOf("export async function POST"))).not.toContain("X-Proof-Not-Started");
    expect(route).not.toContain("PROOF_NOT_STARTED");
  });
});

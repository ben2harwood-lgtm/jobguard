import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

// Codex outside review BA11 P1: a checked example certificate already on a job must never block a pilot builder's own
// certificate, or the job could never be billed (the example can't complete the stage and can't be removed).
vi.mock("@jobguard/db", async importOriginal => ({
  ...await importOriginal<typeof import("@jobguard/db")>(),
  readV2JobProofStatement: vi.fn(async () => ({ requiredEvidenceType: "electrical_certificate", stage: "electrical-stage" })),
  listConfirmedPracticeScopes: vi.fn(async () => [{ id: "scope-1" }]),
}));
const { generatePracticePng } = await import("./proof.application.js");
const { V2ProofApplication } = await import("./v2-proof.application.js");

const example = createHash("sha256").update(generatePracticePng("electrical-certificate")).digest("hex");
const own = createHash("sha256").update("a builder's own certificate photo").digest("hex");
type Row = { expected_sha256: string; declared_type: string | null };
// A fake transaction answering each of the proof reads by what the SQL selects.
const tx = (verified: Row[], uploads: (Row & { id: string; state: string; replaceable: boolean })[] = []) => ({ $client: { query: vi.fn(async (sql: string) => {
  if (sql.includes("u.state IN ('pending','quarantined') ORDER BY u.id FOR UPDATE")) return { rows: [] };
  if (sql.includes("u.state='verified' AND e.kind='original'")) return { rows: verified };
  if (sql.includes("SELECT 1 FROM app.job j")) return { rows: [{}] };
  if (sql.includes("ORDER BY u.created_at DESC")) return { rows: uploads.map(row => ({ ...row, object_version_id: "v1", evidence_id: "e1" })) };
  return { rows: [] };
}) } });
const app = () => new V2ProofApplication({} as Pool, "session-1") as unknown as {
  retireExpired(db: unknown, editor: string, jobId: string, scopeItemId: string, newUploadId: string, requiredType: string): Promise<unknown[]>;
  project(db: unknown, jobId: string): Promise<{ upload: { id: string; matchesRequirement: boolean; replaceable: boolean } | null }>;
};
const retire = (rows: Row[]) => app().retireExpired(tx(rows), "m1", "job-1", "scope-1", "new-upload", "electrical_certificate");
const exampleUpload = { id: "u-example", state: "verified", replaceable: false, expected_sha256: example, declared_type: null };

afterEach(() => vi.unstubAllEnvs());

describe("BA11: a checked example certificate on a pilot job", () => {
  it("doesn't stop the builder attaching their own certificate", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    await expect(retire([{ expected_sha256: example, declared_type: null }])).resolves.toEqual([]);
  });
  it("is left out of the proof panel, so the builder is asked for their own certificate", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    expect((await app().project(tx([], [exampleUpload]), "job-1")).upload).toBeNull();
    const mine = { id: "u-own", state: "pending", replaceable: false, expected_sha256: own, declared_type: "electrical_certificate" };
    expect((await app().project(tx([], [exampleUpload, mine]), "job-1")).upload).toMatchObject({ id: "u-own", matchesRequirement: true });
  });
  it("still lets a checked certificate of the builder's own stop a second attach", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    await expect(retire([{ expected_sha256: own, declared_type: "electrical_certificate" }])).rejects.toMatchObject({ code: "V2_PROOF_ALREADY_CHECKED" });
  });
  it("is unchanged outside the pilot: the checked example still meets the stage and stops a second attach", async () => {
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    await expect(retire([{ expected_sha256: example, declared_type: null }])).rejects.toMatchObject({ code: "V2_PROOF_ALREADY_CHECKED" });
    const view = await app().project(tx([], [exampleUpload]), "job-1");
    expect(view.upload).toMatchObject({ matchesRequirement: true, replaceable: false });
  });
});

it("keeps a live quarantined pilot photo recoverable when the requirement changes", async () => {
  vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  const photo = { id: "photo", state: "quarantined", replaceable: false, expected_sha256: own, declared_type: "completion_photo" };
  const cert = { ...photo, id: "cert", state: "verified", declared_type: "electrical_certificate" };
  expect((await app().project(tx([], [cert, photo]), "job-1")).upload?.id).toBe("photo");
  const db = { $client: { query: async () => ({ rows: [{ ...photo, expired: false }] }) } };
  await expect(app().retireExpired(db, "m1", "job-1", "scope-1", "new", "electrical_certificate"))
    .rejects.toMatchObject({ code: "V2_PROOF_UPLOAD_IN_PROGRESS" });
});

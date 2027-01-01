import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MAIN_PHOTO_SOURCE_GATE, V2_PHOTO_SOURCE_GATE, proofAddedByBuilder, v2PhotoSourceSql } from "./v2-final-check-photo.js";

// Main's worker query text, exactly as shadow-detection-repository.ts passes it.
const worker = readFileSync(new URL("./shadow-detection-repository.ts", import.meta.url), "utf8");
const mainSql = worker.slice(worker.indexOf("v2PhotoSourceSql(db.$client, `") + "v2PhotoSourceSql(db.$client, `".length).split("`)")[0]!;
const client = (v2: boolean) => ({ query: vi.fn(async () => ({ rows: [{ v2 }] })) });

describe("Q74 B2 V2 Final Check photo source", () => {
  it("main's worker text carries main's gate exactly once", () => {
    expect(mainSql.split(MAIN_PHOTO_SOURCE_GATE)).toHaveLength(2);
    expect(mainSql).toContain("app.authenticate_practice_session(j.practice_session_digest::text,j.tenant_id)");
  });
  it("off the V2 database returns main's text byte for byte and runs only current_database()", async () => {
    const off = client(false);
    expect(await v2PhotoSourceSql(off, mainSql)).toBe(mainSql);
    expect(off.query).toHaveBeenCalledOnce();
    expect(off.query.mock.calls[0]).toEqual(["SELECT current_database()='jobguard_v2_local' AS v2"]);
  });
  it("on the V2 database swaps only the gate, for the practice tenant and this job's observation scope", async () => {
    const v2 = await v2PhotoSourceSql(client(true), mainSql);
    expect(v2).toBe(mainSql.replace(MAIN_PHOTO_SOURCE_GATE, V2_PHOTO_SOURCE_GATE));
    expect(v2).not.toContain("authenticate_practice_session");
    expect(v2).not.toContain("jobguard_synthetic_demo");
    expect(v2).toContain("app.v2_observation_job(j.tenant_id, j.id, j.practice_session_digest::text)");
  });
  it("refuses to run if main's text drifts from the gate it replaces", async () => {
    await expect(v2PhotoSourceSql(client(true), mainSql.replace("j.provenance<>'imported'", "true"))).rejects.toThrow("FINAL_CHECK_PHOTO_SOURCE_DRIFT");
  });
});

describe("PILOT-PROOF builder-added proof probe", () => {
  // Like Postgres: a statement naming a table that doesn't exist fails before it runs, whatever its WHERE says.
  const database = (applied: boolean, added = false) => ({ query: vi.fn(async (text: string) => {
    if (!applied && /FROM app\.v2_proof_upload_declaration/u.test(text)) throw Object.assign(new Error('relation "app.v2_proof_upload_declaration" does not exist'), { code: "42P01" });
    return { rows: [text.includes("to_regclass") && !text.includes("EXISTS") ? { present: applied } : { added }] };
  }) });
  it("on a database without 2363 answers no and never names the table", async () => {
    const db = database(false);
    await expect(proofAddedByBuilder(db, "t", "j", "s")).resolves.toBe(false);
    expect(db.query).toHaveBeenCalledOnce();
  });
  it("with 2363 reads the declaration", async () => {
    await expect(proofAddedByBuilder(database(true, true), "t", "j", "s")).resolves.toBe(true);
    await expect(proofAddedByBuilder(database(true, false), "t", "j", "s")).resolves.toBe(false);
  });
  it("the worker no longer probes and reads the table in one statement", () => {
    expect(worker).not.toMatch(/to_regclass\('app\.v2_proof_upload_declaration'\) IS NOT NULL\s+AND EXISTS/u);
    expect(worker).toContain("proofAddedByBuilder(db.$client, context.tenantId, m.comparisons.jobId, s.sourceRef)");
  });
});

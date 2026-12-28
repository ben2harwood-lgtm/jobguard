import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MAIN_PHOTO_SOURCE_GATE, V2_PHOTO_SOURCE_GATE, v2PhotoSourceSql } from "./v2-final-check-photo.js";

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

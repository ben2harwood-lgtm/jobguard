import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, RAW_FINAL_TEXT_CONFIRM, rawFinalTextCleanup } from "../src/index.js";
import { closeTestPools, freePort } from "./pool-test-utils.js";

// Practice-data clean-up of the old rawFinalText key (Ben approved, 30 Nov 2026). Only that key is removed, only in a
// practice database, the immutability trigger is back on afterwards, and nothing else in any row changes.
const TENANT = "10000000-0000-4000-8000-000000000001";
let pg: EmbeddedPostgres, owner: Pool, other: Pool, dir: string;
const source = async (pool: Pool, id: string, acquisition: Record<string, unknown> | null) => {
  const text = `Fictional capture ${id.slice(-4)}`;
  await pool.query(`INSERT INTO app.capture_source(id,tenant_id,kind,content_bytes,content_text,sha256,acquisition_metadata,audio_byte_length)
    VALUES($1,$2,'text',$3,$4,$5,$6,0)`, [id, TENANT, Buffer.from(text), text, createHash("sha256").update(text).digest("hex"), acquisition]);
};
const acquisition = { contractVersion: "browser_local_dictation_v1", language: "en-GB", processLocally: true, audioUploaded: false, audioStored: false, humanEdited: true };
const legacyA = "30000000-0000-4000-8000-00000000000a", legacyB = "30000000-0000-4000-8000-00000000000b", modern = "30000000-0000-4000-8000-00000000000c", typed = "30000000-0000-4000-8000-00000000000d";
const rows = async (pool: Pool) => (await pool.query("SELECT id, content_text, sha256, acquisition_metadata FROM app.capture_source ORDER BY id")).rows;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "raw-final-text-pg-"));
  const port = await freePort(56000, 500);
  pg = new EmbeddedPostgres({ databaseDir: dir, port, user: "postgres", password: "synthetic-test-only", persistent: false,
    createPostgresUser: process.getuid?.() === 0, initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => undefined });
  await pg.initialise(); await pg.start();
  await pg.createDatabase("jobguard_synthetic_demo"); await pg.createDatabase("jobguard_live_like");
  owner = new Pool({ database: "jobguard_synthetic_demo", host: "127.0.0.1", port, user: "postgres", password: "synthetic-test-only" });
  other = new Pool({ database: "jobguard_live_like", host: "127.0.0.1", port, user: "postgres", password: "synthetic-test-only" });
  await migrate(owner); await migrate(other);
  for (const pool of [owner, other]) {
    await source(pool, legacyA, { ...acquisition, rawFinalText: "Fictional words Zephyrquill one" });
    await source(pool, legacyB, { ...acquisition, humanEdited: false, rawFinalText: "Fictional words Zephyrquill two" });
    await source(pool, modern, acquisition);
    await source(pool, typed, null);
  }
}, 120_000);
afterAll(async () => { await closeTestPools(owner, other); await pg?.stop(); await rm(dir, { recursive: true, force: true }); });

describe("rawFinalText practice clean-up", () => {
  it("refuses any database that is not a practice database, and changes nothing there", async () => {
    const before = await rows(other);
    for (const mode of ["count", "export"] as const) await expect(rawFinalTextCleanup(other, mode)).rejects.toMatchObject({ code: "NOT_PRACTICE_DATABASE" });
    await expect(rawFinalTextCleanup(other, "delete", RAW_FINAL_TEXT_CONFIRM)).rejects.toMatchObject({ code: "NOT_PRACTICE_DATABASE" });
    expect(await rows(other)).toEqual(before);
  });
  it("counts and exports without changing anything; the export holds ids and hashes, never the words", async () => {
    const before = await rows(owner);
    expect(await rawFinalTextCleanup(owner, "count")).toMatchObject({ found: 2, removed: 0, rows: [] });
    const exported = await rawFinalTextCleanup(owner, "export");
    expect(exported.rows.map(row => row.sourceId)).toEqual([legacyA, legacyB]);
    expect(exported.rows[0]!.valueSha256).toBe(createHash("sha256").update("Fictional words Zephyrquill one").digest("hex"));
    expect(JSON.stringify(exported)).not.toMatch(/Zephyrquill/u);
    expect(await rows(owner)).toEqual(before);
  });
  it("needs the exact confirmation to delete", async () => {
    await expect(rawFinalTextCleanup(owner, "delete")).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await expect(rawFinalTextCleanup(owner, "delete", "yes")).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect((await rawFinalTextCleanup(owner, "count")).found).toBe(2);
  });
  it("removes only the rawFinalText key, keeps every other value, and leaves the rows immutable again", async () => {
    const before = await rows(owner);
    expect(await rawFinalTextCleanup(owner, "delete", RAW_FINAL_TEXT_CONFIRM)).toMatchObject({ found: 2, removed: 2 });
    const after = await rows(owner);
    expect(after).toEqual(before.map(row => {
      if (!row.acquisition_metadata?.rawFinalText) return row;
      const { rawFinalText: _gone, ...rest } = row.acquisition_metadata;
      return { ...row, acquisition_metadata: rest };
    }));
    expect(JSON.stringify(after)).not.toMatch(/Zephyrquill|rawFinalText/u);
    await expect(owner.query("UPDATE app.capture_source SET content_text = content_text WHERE id = $1", [legacyA])).rejects.toMatchObject({ code: "55000" });
    expect(await rawFinalTextCleanup(owner, "delete", RAW_FINAL_TEXT_CONFIRM)).toMatchObject({ found: 0, removed: 0 });
  });
});

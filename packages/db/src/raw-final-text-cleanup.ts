import { createHash } from "node:crypto";
import type { Pool } from "pg";

/**
 * Practice-data clean-up (Ben approved, 30 Nov 2026 11:35 UK: "delete the old rawFinalText rows on practice data").
 * RT-FIX-16 stopped storing the recogniser's unedited words (`rawFinalText`); capture sources saved before it still hold
 * them in `acquisition_metadata`. This removes only that key, only in a practice database, and nothing else.
 *
 * Modes: "count" and "export" change nothing ("export" lists source ids and a SHA-256 of each removed value, never the
 * words). "delete" needs the exact confirmation phrase, runs in one transaction with the immutability trigger lifted for
 * that transaction only, and records nothing but the key removal. It must run with the table owner's connection.
 */
export const RAW_FINAL_TEXT_CONFIRM = "delete-practice-raw-final-text";
const PRACTICE_DATABASES = new Set(["jobguard_synthetic_demo", "jobguard_v2_local"]);
export type RawFinalTextRow = { tenantId: string; sourceId: string; valueSha256: string };
export type RawFinalTextResult = { mode: "count" | "export" | "delete"; database: string; found: number; removed: number; rows: RawFinalTextRow[] };

export class RawFinalTextCleanupError extends Error {
  constructor(readonly code: "NOT_PRACTICE_DATABASE" | "CONFIRMATION_REQUIRED" | "COUNT_CHANGED") { super(code); }
}

export async function rawFinalTextCleanup(owner: Pool, mode: "count" | "export" | "delete", confirm?: string): Promise<RawFinalTextResult> {
  if (mode === "delete" && confirm !== RAW_FINAL_TEXT_CONFIRM) throw new RawFinalTextCleanupError("CONFIRMATION_REQUIRED");
  const client = await owner.connect();
  try {
    await client.query("BEGIN");
    const database = (await client.query<{ database: string }>("SELECT current_database() AS database")).rows[0]!.database;
    if (!PRACTICE_DATABASES.has(database)) throw new RawFinalTextCleanupError("NOT_PRACTICE_DATABASE");
    // Lock first, so the rows listed are exactly the rows changed.
    if (mode === "delete") await client.query("LOCK TABLE app.capture_source IN SHARE ROW EXCLUSIVE MODE");
    const found = (await client.query<{ tenant_id: string; id: string; value: string }>(
      `SELECT tenant_id, id, acquisition_metadata->>'rawFinalText' AS value FROM app.capture_source
       WHERE acquisition_metadata ? 'rawFinalText' ORDER BY tenant_id, id`)).rows;
    const rows = found.map(row => ({ tenantId: row.tenant_id, sourceId: row.id,
      valueSha256: createHash("sha256").update(row.value ?? "", "utf8").digest("hex") }));
    let removed = 0;
    if (mode === "delete" && found.length) {
      await client.query("ALTER TABLE app.capture_source DISABLE TRIGGER capture_source_immutable");
      removed = (await client.query(`UPDATE app.capture_source SET acquisition_metadata = acquisition_metadata - 'rawFinalText'
        WHERE acquisition_metadata ? 'rawFinalText'`)).rowCount ?? 0;
      await client.query("ALTER TABLE app.capture_source ENABLE TRIGGER capture_source_immutable");
      if (removed !== found.length) throw new RawFinalTextCleanupError("COUNT_CHANGED");
    }
    await client.query(mode === "delete" ? "COMMIT" : "ROLLBACK");
    return { mode, database, found: found.length, removed, rows: mode === "count" ? [] : rows };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

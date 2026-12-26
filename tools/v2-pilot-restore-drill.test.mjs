// FM-R1: the restore drill's arguments, tool check and report, without a database (the real-PostgreSQL run is
// tools/v2/pilot-restore-drill.integration.test.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { backupTime, objectChecks, parseArgs, renderReport, requireTools, scratchUrls } from "./v2/pilot-restore-drill.mjs";

test("FM-R1: the backup stamp from backup.sh and ISO times are both read as the backup time", () => {
  assert.equal(backupTime("20261220T0230Z").toISOString(), "2026-12-20T02:30:00.000Z");
  assert.equal(backupTime("2026-12-20T02:30:00Z").toISOString(), "2026-12-20T02:30:00.000Z");
  assert.throws(() => backupTime("last night"), /--backup-at must be the backup stamp/u);
});

test("FM-R1: scratch, dump and backup time are required; unknown options are refused", () => {
  const options = parseArgs(["--scratch", "postgresql://a@10.0.0.2/x", "--live", "postgresql://a@10.0.0.3/x", "--dump=/root/restore/db.dump", "--backup-at", "20261220T0230Z"]);
  assert.equal(options.dump, "/root/restore/db.dump");
  assert.equal(options.backupAt.toISOString(), "2026-12-20T02:30:00.000Z");
  assert.throws(() => parseArgs(["--dump", "x", "--backup-at", "20261220T0230Z"]), /--scratch is required/u);
  // Without the live server the drill can't tell scratch from live, so it refuses to start.
  assert.throws(() => parseArgs(["--scratch", "x", "--dump", "y", "--backup-at", "20261220T0230Z"]), /--live is required/u);
  assert.throws(() => parseArgs(["--scratch", "x", "--live", "z", "--dump", "y", "--backup-at", "20261220T0230Z", "--force"]), /Unknown option --force/u);
  assert.deepEqual(scratchUrls("postgresql://u:p@10.0.0.2:5432/anything"), {
    maintenance: "postgresql://u:p@10.0.0.2:5432/postgres", restored: "postgresql://u:p@10.0.0.2:5432/jobguard_v2_local" });
});

test("FM-R1: only PostgreSQL 16 client tools are accepted, as on the pilot server", () => {
  assert.doesNotThrow(() => requireTools(() => ({ stdout: "pg_restore (PostgreSQL) 16.10\n" })));
  assert.throws(() => requireTools(() => ({ stdout: "pg_restore (PostgreSQL) 17.2\n" })), /pg_restore 16 is needed/u);
  assert.throws(() => requireTools(() => ({ error: new Error("ENOENT") })), /pg_restore 16 is needed/u);
});

test("FM-R1: the report says FAIL and lists each problem when a check fails", () => {
  const report = renderReport({
    backupAt: new Date("2026-12-20T02:30:00Z"), restoreSeconds: 42.04, finishedAt: new Date("2026-12-21T09:00:00Z"),
    checks: [{ name: "Every row recorded up to the backup time is on the copy", ok: false, problems: ["app.job: 1 row(s) dated before the backup are missing"], note: "" }],
    flight: { outbox: [], sentSince: [], jobs: 0, objectsWithoutRow: null, rowsWithoutObject: null, moneyAfter: null, newestLive: "2026-12-20T09:30:00Z" },
  });
  assert.match(report, /^# Pilot restore drill, 2026-12-21$/mu);
  assert.match(report, /Restore took: 42\.0 s/u);
  assert.match(report, /Data-loss window: 420 min/u);
  assert.match(report, /Result: FAIL/u);
  assert.match(report, /- FAIL: Every row recorded .*\n {2}- app\.job: 1 row\(s\) dated before the backup are missing/u);
  assert.match(report, /Stored objects with no row: not checked \(no --objects\)/u);
});

test("FM-R1: with --objects, an evidence row whose object key is not in the storage backup fails the drill", () => {
  assert.deepEqual(objectChecks({ rowsWithoutObject: null }), [], "no object list, no object check");
  assert.equal(objectChecks({ rowsWithoutObject: [] })[0].ok, true);
  const [missing] = objectChecks({ rowsWithoutObject: ["firm-a/photo-2.jpg"] });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.problems, ["no object for firm-a/photo-2.jpg"]);
});

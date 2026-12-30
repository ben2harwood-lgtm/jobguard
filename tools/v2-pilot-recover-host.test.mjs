import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Review BA29: deploy/pilot/recover.sh, run as on the host, with docker answered by a shim. The recovery itself
// (tools/v2/pilot-recover.mjs, tested against real PostgreSQL in tools/v2/pilot-update.integration.test.mjs) is
// stood in for by the shim's "compose run", which writes the outcome file the real one writes.
const pilot = fileURLToPath(new URL("../deploy/pilot/", import.meta.url));
const shim = `#!/usr/bin/env bash
echo "docker $*" >> "$SHIM_LOG"
case "$1" in
  rm) exit 0 ;;
  ps) exit 0 ;;
  image)
    case "$2" in
      inspect) [[ "\${SHIM_PREVIOUS:-yes}" == yes ]] && exit 0 || exit 1 ;;
      tag) [[ "\${SHIM_TAG:-ok}" == ok ]] && exit 0 || exit 1 ;;
    esac ;;
  compose)
    all="$*"
    case "$all" in
      *" run "*) [[ -n "\${SHIM_OUTCOME:-}" ]] && printf '%s\\n' "$SHIM_OUTCOME" > backups/.recover-outcome; exit "\${SHIM_RUN_STATUS:-0}" ;;
      *pg_database_size*) echo 1000; exit 0 ;;
      *system_identifier*) echo 7000000000000000001; exit 0 ;;
      *" exec "*) echo 0; exit 0 ;;
      *) exit 0 ;;
    esac ;;
esac
exit 2
`;

function host({ outcome, previous = "yes", stale, status = 0, tag = "ok" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "recover-host-"));
  try {
    const dir = join(root, "pilot");
    mkdirSync(dir);
    for (const file of ["recover.sh", "update-cleanup.sh"]) copyFileSync(join(pilot, file), join(dir, file));
    writeFileSync(join(dir, ".env"), "");
    if (stale) { mkdirSync(join(dir, "backups")); writeFileSync(join(dir, "backups", ".recover-outcome"), `${stale}\n`); }
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "docker"), shim);
    chmodSync(join(bin, "docker"), 0o755);
    const log = join(root, "docker.log");
    const run = spawnSync("bash", [join(dir, "recover.sh")], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, SHIM_LOG: log, SHIM_OUTCOME: outcome ?? "", SHIM_PREVIOUS: previous, SHIM_RUN_STATUS: String(status), SHIM_TAG: tag, UPDATER_CLEANUP_LIMIT: "2" },
    });
    const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
    return { code: run.status, out: run.stdout, err: run.stderr, tagged: tag === "ok" && /docker image tag jobguard-pilot:previous jobguard-pilot:current/u.test(calls),
      started: /docker compose .* up -d/u.test(calls), left: existsSync(join(dir, "backups", ".recover-outcome")) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("BA29 recover.sh: after a real database rollback the apps start on the image from before the update", () => {
  const run = host({ outcome: "restored" });
  assert.equal(run.code, 0, run.err);
  assert.equal(run.tagged, true, "jobguard-pilot:previous becomes current");
  assert.equal(run.started, true);
  assert.equal(run.left, false, "the outcome file is removed once read");
  assert.match(run.out, /pilot recovered/u);
});

test("BA29 recover.sh: a rollback with no previous image (or no answer from docker) leaves the apps stopped, never on the failed release", () => {
  const run = host({ outcome: "restored", previous: "no" });
  assert.equal(run.code, 1);
  assert.equal(run.tagged, false);
  assert.equal(run.started, false, "the apps are not started on jobguard-pilot:current");
  assert.match(run.err, /not starting the apps: the database was restored, but the image from before the update \(jobguard-pilot:previous\) is missing/u);
});

test("BA29 recover.sh: an unfreeze-only recovery changes no image and leaves starting the apps to the update", () => {
  const run = host({ outcome: "unfrozen" });
  assert.equal(run.code, 0, run.err);
  assert.equal(run.tagged, false, "the image the database was migrated for is not rolled back");
  assert.equal(run.started, false);
  assert.match(run.out, /nothing was restored.*run deploy\/pilot\/update\.sh again/su);
});

test("BA29 recover.sh: no outcome, a stale one, or a refused recovery starts nothing", () => {
  for (const [name, options] of [["missing", {}], ["stale", { stale: "restored" }], ["unexpected", { outcome: "maybe" }]]) {
    const run = host(options);
    assert.equal(run.code, 1, name);
    assert.equal(run.tagged || run.started, false, `${name}: no image change, no start`);
    assert.match(run.err, /recovery did not say what it did.*docker image tag jobguard-pilot:previous jobguard-pilot:current, then up -d\), never on jobguard-pilot:current/su, name);
  }
  const refused = host({ outcome: "restored", status: 1 });
  assert.notEqual(refused.code, 0);
  assert.equal(refused.tagged || refused.started, false, "a refused recovery starts nothing");
});

test("BA29 recover.sh (Claude round 9, B): a failed retag after a restore starts nothing and says how to go back", () => {
  const run = host({ outcome: "restored", tag: "fail" });
  assert.equal(run.code, 1);
  assert.equal(run.started, false, "never up -d on the failed release");
  assert.match(run.err, /tagging jobguard-pilot:previous as current failed.*docker image tag jobguard-pilot:previous jobguard-pilot:current, then up -d/su);
});

test("a backup following an unfreeze-only recovery cannot restart stopped writers", () => {
  const root = mkdtempSync(join(tmpdir(), "pilot-stopped-backup-"));
  try {
    copyFileSync(join(pilot, "backup.sh"), join(root, "backup.sh"));
    writeFileSync(join(root, ".env"), "");
    writeFileSync(join(root, "docker"), shim.replace('all="$*"', 'all="$*"\n    echo objects'), { mode: 0o755 });
    const log = join(root, "calls");
    const run = spawnSync("bash", [join(root, "backup.sh")], {
      encoding: "utf8", env: { PATH: `${root}:${process.env.PATH}`, SHIM_LOG: log },
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /backup refused: api was not running/u);
    const calls = readFileSync(log, "utf8");
    assert.match(calls, / ps --services --status running/u);
    assert.doesNotMatch(calls, / (?:stop|start|up|exec) /u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

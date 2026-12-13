// Merge-speed fix 1 (Ben, 13 Dec 2026): V2 migration numbers that never need renumbering.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { migrationOrderViolations, isV2MigrationText } from "./agent-lane-boundary-lint.mjs";
import { renumber } from "./migration-renumber.mjs";
import { LISTED_V2_MIGRATIONS, declaredAfter, definedObjects, lateV2Migrations, listedInBootstrap, v2MigrationOrderProblems } from "./v2/migration-order.mjs";

const gate = (body = "") => `BEGIN;\nDO $v2$\nBEGIN\n  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;\n${body}\nEND $v2$;\nCOMMIT;\n`;
const P = "packages/db/migrations/";

test("the bootstrap's explicit V2 list is closed and nothing on this tree is late yet, or is in order", () => {
  const source = readFileSync(new URL("./v2/bootstrap.mjs", import.meta.url), "utf8");
  assert.deepEqual(listedInBootstrap(source), [...LISTED_V2_MIGRATIONS]);
  assert.equal(LISTED_V2_MIGRATIONS.at(-1), "2314_v2_audit_firm_resolver_read.sql");
  assert.ok(source.includes("for (const migration of lateV2Migrations()) await client.query(migration.sql);"));
  // Late migrations run after the whole closed list, before the seed.
  assert.ok(source.indexOf("lateV2Migrations()) await") > source.indexOf("2314_v2_audit_firm_resolver_read.sql"));
  assert.ok(source.indexOf("lateV2Migrations()) await") < source.indexOf("await seedV2("));
  lateV2Migrations(); // throws on any problem in this tree
});

test("adding a line to the closed list is refused", (t) => {
  const root = mkdtempSync(join(tmpdir(), "v2-order-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = readFileSync(new URL("./v2/bootstrap.mjs", import.meta.url), "utf8")
    .replace("  for (const migration", '  await client.query(readFileSync(new URL("../../packages/db/migrations/2313_v2_new.sql", import.meta.url), "utf8"));\n  for (const migration');
  assert.throws(() => lateV2Migrations({ bootstrapSource: source }), /explicit V2 migration list is closed/u);
});

test("late migrations run in number order, from both directories, gate required in packages/db", (t) => {
  const root = mkdtempSync(join(tmpdir(), "v2-order-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, "pkg"), tools = join(root, "tools"); mkdirSync(pkg); mkdirSync(tools);
  for (const name of LISTED_V2_MIGRATIONS) writeFileSync(join(pkg, name), gate());
  writeFileSync(join(pkg, "2320_v2_b.sql"), gate("-- b"));
  writeFileSync(join(pkg, "2313_v2_a.sql"), gate("-- a"));
  writeFileSync(join(pkg, "2108_main_only.sql"), "BEGIN;\nCOMMIT;\n"); // no V2 gate: the shared runner's, not the bootstrap's
  writeFileSync(join(tools, "2315_v2_lock.sql"), "DO $$ BEGIN END $$;\n");
  const source = readFileSync(new URL("./v2/bootstrap.mjs", import.meta.url), "utf8");
  const late = lateV2Migrations({ packagesDir: pathToFileURL(pkg + "/"), toolsDir: pathToFileURL(tools + "/"), bootstrapSource: source });
  assert.deepEqual(late.map((m) => m.name), ["2313_v2_a.sql", "2315_v2_lock.sql", "2320_v2_b.sql"]);
});

test("order problems: shared numbers, after a higher number, and two definitions of one object without v2-after", () => {
  const fn = (body) => gate(`CREATE OR REPLACE FUNCTION app.v2_party_hidden(t uuid) RETURNS boolean AS $f$ ${body} $f$ LANGUAGE sql;`);
  assert.deepEqual(v2MigrationOrderProblems([{ name: "2391_v2_a.sql", sql: gate() }, { name: "2392_v2_b.sql", sql: gate() }]), []);
  assert.match(v2MigrationOrderProblems([{ name: "2303_v2_dup.sql", sql: gate() }]).join(), /shares number 2303/u);
  assert.match(v2MigrationOrderProblems([{ name: "2391_v2_a.sql", sql: gate() }, { name: "2391_v2_b.sql", sql: gate() }]).join(), /shares number 2391/u);
  assert.match(v2MigrationOrderProblems([{ name: "2391_v2_a.sql", sql: `-- v2-after: 2395_v2_b\n${gate()}` }, { name: "2395_v2_b.sql", sql: gate() }]).join(), /lower number/u);
  assert.match(v2MigrationOrderProblems([{ name: "2391_v2_a.sql", sql: `-- v2-after: 2399_v2_nope\n${gate()}` }]).join(), /not a V2 migration/u);
  // Two late migrations replacing the same routine: the later one must know it runs last.
  const both = [{ name: "2391_v2_a.sql", sql: fn("a") }, { name: "2395_v2_b.sql", sql: fn("b") }];
  assert.match(v2MigrationOrderProblems(both).join(), /both define function:app\.v2_party_hidden/u);
  both[1].sql = `-- v2-after: 2391_v2_a\n${both[1].sql}`;
  assert.deepEqual(v2MigrationOrderProblems(both), []);
  // Redefining a closed-list migration's routine is fine: late always runs after the list.
  assert.deepEqual(v2MigrationOrderProblems([{ name: "2391_v2_a.sql", sql: `-- v2-after: 2106_v2_job_firm_lock\n${fn("a")}` }]).filter((p) => !/not a V2/u.test(p)), []);
});

test("definedObjects and declaredAfter read functions, views, triggers and policies, not comments", () => {
  const sql = `-- CREATE OR REPLACE FUNCTION app.commented()\n-- v2-after: 2295_v2_handover_version, 2296_v2_handover_release\nCREATE OR REPLACE FUNCTION app.f(x int)\nCREATE VIEW app.v AS SELECT 1;\nCREATE TRIGGER t1 BEFORE INSERT ON app.x FOR EACH ROW EXECUTE FUNCTION app.f();\nCREATE POLICY p1 ON app.y USING (true);`;
  assert.deepEqual([...definedObjects(sql)].sort(), ["function:app.f", "policy:app.y.p1", "trigger:app.x.t1", "view:app.v"]);
  assert.deepEqual(declaredAfter(sql), ["2295_v2_handover_version", "2296_v2_handover_release"]);
});

test("the lane lint lets a V2 migration keep a number below the base's highest, but never a used number", () => {
  const base = [`${P}0806_main.sql`, `${P}2303_v2_imported_party.sql`, `${P}2310_v2_landed.sql`];
  const late = (file) => file.includes("_v2_");
  assert.deepEqual(migrationOrderViolations(base, [`${P}2305_v2_mine.sql`], late), [], "a free number below 2310 is fine");
  assert.match(migrationOrderViolations(base, [`${P}2310_v2_mine.sql`], late).join(), /shares number 2310/u);
  assert.match(migrationOrderViolations(base, [`${P}2305_v2_a.sql`, `${P}2305_v2_b.sql`], late).join(), /shares number 2305/u);
  // A main (ordered) migration still has to be above the base's highest.
  assert.match(migrationOrderViolations(base, [`${P}0807_main_fix.sql`]).join(), /must be numbered above 2310/u);
  assert.equal(isV2MigrationText(`${P}2305_v2_x.sql`, gate()), true);
  assert.equal(isV2MigrationText(`${P}2305_v2_x.sql`, "BEGIN;\nCOMMIT;\n"), false, "no V2 gate: ordered like main");
  assert.equal(isV2MigrationText(`${P}0805_x.sql`, gate()), false);
});

test("renumber leaves a V2 migration alone after another lands, and moves it only on a real clash", (t) => {
  const root = mkdtempSync(join(tmpdir(), "v2-renumber-")), cwd = join(root, "repo");
  mkdirSync(cwd); t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  const write = (path, text) => { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), text); };
  git("init", "-b", "main"); git("config", "user.name", "t"); git("config", "user.email", "t@example.invalid"); git("config", "commit.gpgsign", "false");
  write(`${P}2303_v2_imported_party.sql`, gate()); git("add", "-A"); git("commit", "-m", "base");
  git("switch", "-c", "piece"); write(`${P}2313_v2_mine.sql`, gate("-- mine")); git("add", "-A"); git("commit", "-m", "mine");
  git("switch", "main"); write(`${P}2320_v2_other.sql`, gate("-- other")); git("add", "-A"); git("commit", "-m", "other landed first");
  git("switch", "piece"); git("merge", "--no-edit", "main");
  assert.deepEqual(renumber({ cwd, base: "main" }).plan, [], "2313 stays 2313 though the base now has 2320");
  git("switch", "main"); write(`${P}2313_v2_taken.sql`, gate("-- taken")); git("add", "-A"); git("commit", "-m", "someone used 2313");
  git("switch", "piece"); git("merge", "--no-edit", "main");
  assert.equal(renumber({ cwd, base: "main" }).plan.length, 1, "a real number clash still renumbers");
});

test("renumber --write reserves kept V2 numbers, splits a shared number, and follows v2-after headers", (t) => {
  const root = mkdtempSync(join(tmpdir(), "v2-renumber-write-")), cwd = join(root, "repo");
  mkdirSync(cwd); t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  const write = (path, text) => { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), text); };
  const files = () => git("ls-files", P).split("\n").filter(Boolean).map((f) => f.slice(P.length)).sort();
  git("init", "-b", "main"); git("config", "user.name", "t"); git("config", "user.email", "t@example.invalid"); git("config", "commit.gpgsign", "false");
  write(`${P}2314_v2_base.sql`, gate()); git("add", "-A"); git("commit", "-m", "base");
  // Case 1: 2313 clashes with the base; the kept 2315 must not be handed out again.
  git("switch", "-c", "one");
  write(`${P}2315_v2_b.sql`, gate("-- b")); write(`${P}2316_v2_c.sql`, `-- v2-after: 2315_v2_b\n${gate("-- c")}`);
  git("add", "-A"); git("commit", "-m", "b c");
  git("switch", "main"); write(`${P}2313_v2_taken.sql`, gate()); git("add", "-A"); git("commit", "-m", "2313 used");
  git("switch", "one"); write(`${P}2313_v2_a.sql`, gate("-- a")); git("add", "-A"); git("commit", "-m", "a clashes");
  git("merge", "--no-edit", "main");
  renumber({ cwd, base: "main", write: true });
  assert.deepEqual(files(), ["2313_v2_taken.sql", "2314_v2_base.sql", "2315_v2_b.sql", "2316_v2_c.sql", "2317_v2_a.sql"], "a skips the kept 2315 and 2316");
  git("commit", "-qm", "renumbered");
  // Case 2: two added V2 files share a free number; one moves. Case 3: a dependent follows its renamed dependency.
  git("switch", "main"); git("switch", "-c", "two");
  write(`${P}2320_v2_x.sql`, gate("-- x")); write(`${P}2320_v2_y.sql`, gate("-- y"));
  write(`${P}2321_v2_dep.sql`, `-- v2-after: 2320_v2_y\n${gate("-- dep")}`);
  git("add", "-A"); git("commit", "-m", "x y dep");
  const result = renumber({ cwd, base: "main", write: true });
  const after = files().filter((f) => !["2313_v2_taken.sql", "2314_v2_base.sql"].includes(f));
  assert.equal(new Set(after.map((f) => f.slice(0, 4))).size, after.length, `no shared numbers: ${after.join(", ")}`);
  const y = after.find((f) => f.endsWith("_v2_y.sql")), dep = after.find((f) => f.endsWith("_v2_dep.sql"));
  assert.ok(Number(dep.slice(0, 4)) > Number(y.slice(0, 4)), "the dependent still runs after y");
  const depText = readFileSync(join(cwd, P, dep), "utf8");
  assert.match(depText, new RegExp(`^-- v2-after: ${y.replace(/\.sql$/u, "")}$`, "mu"), "the header follows y's new name");
  assert.equal(depText.replace(/^-- v2-after:.*\n/u, ""), gate("-- dep"), "every other SQL byte is unchanged");
  assert.ok(result.rewritten.some((f) => f.endsWith("_v2_dep.sql")));
});

test("a packages/db/migrations file can't depend on a late tools/v2/migrations file (the shared runner runs it first)", () => {
  const a = { name: "2391_v2_tool.sql", dir: "tools", sql: gate() };
  const b = { name: "2392_v2_pkg.sql", dir: "packages", sql: `-- v2-after: 2391_v2_tool\n${gate()}` };
  assert.match(v2MigrationOrderProblems([a, b]).join(), /2392_v2_pkg\.sql \(packages\/db\/migrations\) says v2-after 2391_v2_tool, a tools\/v2\/migrations file/u);
  assert.deepEqual(v2MigrationOrderProblems([{ ...a, dir: "packages" }, b]), [], "packages on packages is fine: the shared runner keeps number order");
  assert.deepEqual(v2MigrationOrderProblems([{ ...a }, { ...b, dir: "tools" }]), [], "tools on tools is fine: only the bootstrap runs them");
});

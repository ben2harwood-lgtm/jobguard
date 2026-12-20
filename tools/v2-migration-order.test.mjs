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
import { isWhollyGatedV2 } from "./v2/migration-gate.mjs";
import { LISTED_V2_MIGRATIONS, declaredAfter, definedObjects, lateV2Migrations, listedInBootstrap, v2MigrationOrderProblems } from "./v2/migration-order.mjs";

const gate = (body = "") => `BEGIN;\nDO $v2$\nBEGIN\n  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;\n${body}\nEND $v2$;\nCOMMIT;\n`;
const P = "packages/db/migrations/";

test("the bootstrap's explicit V2 list is closed and nothing on this tree is late yet, or is in order", () => {
  const source = readFileSync(new URL("./v2/schema.mjs", import.meta.url), "utf8");
  assert.deepEqual(listedInBootstrap(source), [...LISTED_V2_MIGRATIONS]);
  assert.equal(LISTED_V2_MIGRATIONS.at(-1), "2321_v2_imported_party_record.sql");
  assert.ok(source.includes("for (const migration of lateV2Migrations()) await client.query(migration.sql);"));
  // Late migrations run after the whole closed list; the shared schema step (P1c) finishes before any seed.
  assert.ok(source.indexOf("lateV2Migrations()) await") > source.indexOf("2321_v2_imported_party_record.sql"));
  assert.doesNotMatch(source, /seedV2/u);
  const bootstrap = readFileSync(new URL("./v2/bootstrap.mjs", import.meta.url), "utf8");
  assert.deepEqual(listedInBootstrap(bootstrap), [], "the rehearsal bootstrap lists no migration of its own");
  assert.ok(bootstrap.indexOf("await provisionV2Schema(") > 0);
  assert.ok(bootstrap.indexOf("await provisionV2Schema(") < bootstrap.indexOf("await seedV2("));
  lateV2Migrations(); // throws on any problem in this tree
});

test("adding a line to the closed list is refused", (t) => {
  const root = mkdtempSync(join(tmpdir(), "v2-order-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = readFileSync(new URL("./v2/schema.mjs", import.meta.url), "utf8")
    .replace("  for (const migration", '  await client.query(readFileSync(new URL("../../packages/db/migrations/2313_v2_new.sql", import.meta.url), "utf8"));\n  for (const migration');
  assert.throws(() => lateV2Migrations({ bootstrapSource: source }), /explicit V2 migration list is closed/u);
});

test("late migrations run in number order, from both directories, gate required in packages/db", (t) => {
  const root = mkdtempSync(join(tmpdir(), "v2-order-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, "pkg"), tools = join(root, "tools"); mkdirSync(pkg); mkdirSync(tools);
  for (const name of LISTED_V2_MIGRATIONS) writeFileSync(join(pkg, name), gate());
  writeFileSync(join(pkg, "2397_v2_b.sql"), gate("-- b"));
  writeFileSync(join(pkg, "2393_v2_a.sql"), gate("-- a"));
  writeFileSync(join(pkg, "2108_main_only.sql"), "BEGIN;\nCOMMIT;\n"); // no V2 gate: the shared runner's, not the bootstrap's
  writeFileSync(join(tools, "2395_v2_lock.sql"), "DO $$ BEGIN END $$;\n");
  const source = readFileSync(new URL("./v2/schema.mjs", import.meta.url), "utf8");
  const late = lateV2Migrations({ packagesDir: pathToFileURL(pkg + "/"), toolsDir: pathToFileURL(tools + "/"), bootstrapSource: source });
  assert.deepEqual(late.map((m) => m.name), ["2393_v2_a.sql", "2395_v2_lock.sql", "2397_v2_b.sql"]);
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

test("a V2 migration must be wholly gated: gate text in a comment or SQL outside the block doesn't count", () => {
  const block = (body = "", gateLine = "IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;") =>
    `DO $v2$\nBEGIN\n  ${gateLine}\n${body}\nEND $v2$;\n`;
  assert.equal(isWhollyGatedV2(gate("CREATE TABLE app.x(id int);")), true);
  assert.equal(isWhollyGatedV2(`-- header\nBEGIN;\n${block()}\n${block()}COMMIT;\n`), true, "several gated blocks");
  assert.equal(isWhollyGatedV2(`BEGIN;\nDO $v2$\nDECLARE n int;\nBEGIN\n  IF current_database() <> 'jobguard_v2_local' OR to_regclass('app.x') IS NULL THEN\n    RETURN;\n  END IF;\nEND $v2$;\nCOMMIT;\n`), true, "DECLARE and extra OR conditions");
  // Bad shape 1: the gate only in a comment.
  const commentOnly = `-- IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;\nBEGIN;\nCREATE TABLE app.x(id int);\nCOMMIT;\n`;
  assert.equal(isWhollyGatedV2(commentOnly), false);
  assert.equal(isWhollyGatedV2(`BEGIN;\nDO $v2$\nBEGIN\n  /* IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF; */\n  CREATE TABLE app.x(id int);\nEND $v2$;\nCOMMIT;\n`), false, "gate commented out inside the block");
  // Bad shape 2: one gated block plus SQL outside it.
  assert.equal(isWhollyGatedV2(`BEGIN;\n${block()}CREATE TABLE app.x(id int);\nCOMMIT;\n`), false, "SQL after the block");
  assert.equal(isWhollyGatedV2(`BEGIN;\nCREATE TABLE app.x(id int);\n${block()}COMMIT;\n`), false, "SQL before the block");
  assert.equal(isWhollyGatedV2(`BEGIN;\n${block()}${block("", "CREATE TABLE app.y(id int);")}COMMIT;\n`), false, "a second block without the gate");
  assert.equal(isWhollyGatedV2(`BEGIN;\n${block("", "CREATE TABLE app.x(id int); IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;")}COMMIT;\n`), false, "gate not first");
  // Codex P2s on #1448: a gate that can be weakened, a DECLARE that runs code first, and nested comments.
  const declared = (decl, gateLine = "IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;") =>
    `BEGIN;\nDO $v2$\nDECLARE ${decl}\nBEGIN\n  ${gateLine}\n  CREATE TABLE app.x(id int);\nEND $v2$;\nCOMMIT;\n`;
  for (const weak of ["AND false", "|| 'x'", "IS NOT TRUE", "AND to_regclass('app.x') IS NULL"]) {
    assert.equal(isWhollyGatedV2(gate().replace("'jobguard_v2_local' THEN", `'jobguard_v2_local' ${weak} THEN`)), false, `gate weakened by ${weak}`);
  }
  assert.equal(isWhollyGatedV2(gate().replace("'jobguard_v2_local' THEN", "'jobguard_v2_local' OR to_regclass('app.x') IS NULL AND false THEN")), true, "OR binds loosest, so the gate still returns");
  assert.equal(isWhollyGatedV2(`BEGIN;\nDO $v2$\nDECLARE n int;\nBEGIN\n  CREATE TABLE app.x(id int);\n  BEGIN\n    IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;\n  END;\nEND $v2$;\nCOMMIT;\n`), false, "DDL before a nested gated block");
  assert.equal(isWhollyGatedV2(declared("n int := app.do_something();")), false, "an initializer that calls a function runs before the gate");
  for (const call of ["n int := app.do_something(1);", "n int := app.f(1, 2);", "n int DEFAULT app.f(3);", "n int = app.f(4);", "n numeric(10,2) := app.f(5);"]) {
    assert.equal(isWhollyGatedV2(declared(call)), false, `a call with numeric arguments is not a type modifier: ${call}`);
  }
  assert.equal(isWhollyGatedV2(declared("n int := (SELECT count(*) FROM app.job);")), false, "a sub-select initializer");
  assert.equal(isWhollyGatedV2(declared("n text := E'it\\'s (' || app.f() || ')';")), false, "an escaped quote can't hide a call");
  assert.equal(isWhollyGatedV2(declared("n text := $q$'$q$; m int := app.f(); o text := 'x';")), false, "a quote inside a dollar string can't hide a call");
  assert.equal(isWhollyGatedV2(declared("n numeric(10,2) := 0; done boolean := false; label constant text := 'BEGIN (x)';")), true, "plain declarations and literals are fine");
  assert.equal(isWhollyGatedV2(`/* outer /* inner */ BEGIN;\nDO $v2$\nBEGIN\n  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;\nEND $v2$;\n*/\nBEGIN;\nCREATE TABLE app.x(id int);\nCOMMIT;\n`), false, "a gate inside a nested comment doesn't count");
  // The lint: a wholly gated file is V2; a file that only mentions the V2 database is refused, not treated as main.
  const file = "packages/db/migrations/2391_v2_x.sql";
  assert.equal(isV2MigrationText(file, gate()), true);
  assert.equal(isV2MigrationText(file, commentOnly), false, "comment-only gate: an ordinary migration, numbered above the base");
  assert.equal(isV2MigrationText(file, `BEGIN;\n${block()}CREATE TABLE app.x(id int);\nCOMMIT;\n`), "malformed");
  assert.equal(isV2MigrationText(file, gate().replace("<>", "!=")), "malformed", "a gate variant is loud, not skipped");
  assert.equal(isV2MigrationText("packages/db/migrations/0901_main.sql", gate()), false);
  const base = ["packages/db/migrations/2314_v2_audit_firm_resolver_read.sql", "packages/db/migrations/2395_main_later.sql"];
  assert.match(migrationOrderViolations(base, [file], () => "malformed").join(), /not wholly gated/u);
  assert.match(migrationOrderViolations(base, [file], () => false).join(), /must be numbered above 2395/u);
  assert.deepEqual(migrationOrderViolations(base, [file], () => true), []);
});

test("discovery refuses an unlisted 2xxx file that names the V2 database but isn't wholly gated", () => {
  const dir = mkdtempSync(join(tmpdir(), "v2-gate-"));
  const pkg = join(dir, "pkg") + "/", tools = join(dir, "tools") + "/";
  mkdirSync(pkg); mkdirSync(tools);
  for (const name of LISTED_V2_MIGRATIONS) writeFileSync(join(pkg, name), gate());
  const bootstrapSource = LISTED_V2_MIGRATIONS.map((n) => `new URL("../../packages/db/migrations/${n}"`).join("\n");
  const run = () => lateV2Migrations({ packagesDir: pathToFileURL(pkg), toolsDir: pathToFileURL(tools), bootstrapSource });
  writeFileSync(join(pkg, "2391_v2_ok.sql"), gate());
  assert.deepEqual(run().map((m) => m.name), ["2391_v2_ok.sql"]);
  writeFileSync(join(pkg, "2392_v2_half.sql"), `BEGIN;\nDO $v2$\nBEGIN\n  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;\nEND $v2$;\nCREATE TABLE app.x(id int);\nCOMMIT;\n`);
  assert.throws(run, /2392_v2_half\.sql name the V2 database but are not wholly gated/u);
  rmSync(dir, { recursive: true, force: true });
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
  git("commit", "-qm", "renumbered two");
  // Case 4 (Codex re-check at cd730a50): a moved file that depends on a KEPT one must still land above it.
  git("switch", "main"); git("switch", "-c", "three");
  write(`${P}2320_v2_a.sql`, gate("-- a")); write(`${P}2321_v2_b.sql`, `-- v2-after: 2320_v2_a\n${gate("-- b")}`);
  write(`${P}2321_v2_c.sql`, gate("-- c"));
  git("add", "-A"); git("commit", "-m", "a b c");
  renumber({ cwd, base: "main", write: true });
  const three = files().filter((f) => !["2313_v2_taken.sql", "2314_v2_base.sql"].includes(f));
  const num = (suffix) => Number(three.find((f) => f.endsWith(suffix)).slice(0, 4));
  assert.equal(num("_v2_a.sql"), 2320, "a keeps its number");
  assert.ok(num("_v2_b.sql") > 2320, `b still runs after the kept a: ${three.join(", ")}`);
  assert.equal(new Set(three.map((f) => f.slice(0, 4))).size, three.length, "no shared numbers");
});

test("a packages/db/migrations file can't depend on a late tools/v2/migrations file (the shared runner runs it first)", () => {
  const a = { name: "2391_v2_tool.sql", dir: "tools", sql: gate() };
  const b = { name: "2392_v2_pkg.sql", dir: "packages", sql: `-- v2-after: 2391_v2_tool\n${gate()}` };
  assert.match(v2MigrationOrderProblems([a, b]).join(), /2392_v2_pkg\.sql \(packages\/db\/migrations\) says v2-after 2391_v2_tool, a tools\/v2\/migrations file/u);
  assert.deepEqual(v2MigrationOrderProblems([{ ...a, dir: "packages" }, b]), [], "packages on packages is fine: the shared runner keeps number order");
  assert.deepEqual(v2MigrationOrderProblems([{ ...a }, { ...b, dir: "tools" }]), [], "tools on tools is fine: only the bootstrap runs them");
});

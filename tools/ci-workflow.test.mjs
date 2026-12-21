import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
// Only the workflow's two-space job blocks and eight-space run blocks are needed.
// Fail on a changed layout rather than silently treating an absent block as valid.
const jobs = Object.fromEntries([...workflow.slice(workflow.indexOf("\njobs:\n") + 7).matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|(?![\s\S]))/gm)]
  .map(([, name, body]) => [name, body]));
// Every job runs on GitHub-hosted runners (workflow change 4, 29 Nov 2026): no self-hosted runner.
const hosted = "    runs-on: ubuntu-latest\n";
// The plan job's outputs; every gate fails closed unless they are exact.
const planOutputs = { MODE: "full", RUN_DB: "true", RUN_WEB: "true", RUN_SEED: "true" };
const resultEnv = { CORE: "core", WEB: "web", SECRETS: "secrets", DEPENDENCY_REVIEW: "dependency-review" };
function runScript(block) {
  const match = block.match(/^        run: \|\n((?:^          .*\n)+)/m);
  assert.ok(match, "expected a literal run script");
  return match[1].replace(/^          /gm, "");
}

test("CI has concurrent core/web jobs behind an always-running checks gate", () => {
  assert.deepEqual(Object.keys(jobs).sort(), ["checks", "core", "core-checks", "core-db", "dependency-review", "full-proof", "plan", "pr-meta", "quick", "secrets", "v2-seed", "web", "web-shards"]);
  const needs = jobs.checks.match(/^    needs: \[([^\]]+)\]$/m)?.[1].split(",").map((name) => name.trim());
  assert.deepEqual(needs?.sort(), ["core", "dependency-review", "plan", "pr-meta", "secrets", "v2-seed", "web"]);
  assert.match(jobs.checks, /^    if: \$\{\{ always\(\) \}\}$/m);
  assert.match(jobs.checks, /^    timeout-minutes: 5$/m);
  assert.equal((jobs.checks.match(/^      - /gm) ?? []).length, 1);
  assert.doesNotMatch(jobs.checks, /checkout|\$\{\{\s*secrets\./);
  assert.doesNotMatch(workflow, /continue-on-error/);
  for (const [envName, job] of Object.entries(resultEnv)) {
    assert.ok(jobs.checks.includes(`${envName}: \${{ needs.${job}.result }}`));
    assert.ok(runScript(jobs.checks).includes(`"\${${envName}:-}" != "success"`));
  }
  assert.match(runScript(jobs.checks), /exit 1/);
});

test("core and web retain their commands, setup pins and candidate SHA guards", () => {
  for (const command of ["typecheck", "lint"]) assert.ok(jobs["core-checks"].includes(`      - run: pnpm ${command}\n`));
  assert.ok(jobs["web-shards"].includes("      - run: pnpm build\n"));
  assert.match(jobs["web-shards"], /^        run: pnpm test:e2e --shard=\$\{\{ matrix.shard \}\}\/6$/m);
  assert.ok(jobs["web-shards"].includes("run: pnpm --filter @jobguard/web exec playwright install --with-deps chromium"));
  for (const name of ["core-checks", "core-db", "web-shards"]) {
    const body = jobs[name];
    // Playwright 1.55.1 cannot install chromium on 26.04, so the browser job stays on 24.04.
    assert.match(body, name === "web-shards" ? /^    runs-on: ubuntu-24\.04$/m : /^    runs-on: ubuntu-latest$/m);
    assert.match(body, /^    timeout-minutes: 90$/m);
    // core-checks always runs; the DB and browser shards run when the plan asks for them.
    if (name === "core-checks") assert.doesNotMatch(body, /^    (?:needs|if):/m);
    else {
      assert.match(body, /^    needs: \[plan\]$/m);
      assert.ok(body.includes(`    if: \${{ needs.plan.outputs.${name === "core-db" ? "run_db" : "run_web"} == 'true' }}\n`));
    }
    assert.ok(body.includes("actions/checkout@v4.2.2\n        with: { fetch-depth: 0, persist-credentials: false }\n      - name: Verify the candidate SHA\n"));
    assert.ok(body.includes("EXPECTED_SHA: ${{ github.sha }}"));
    const script = runScript(body);
    assert.ok(script.includes("actual_sha=$(git rev-parse HEAD)"));
    assert.ok(script.includes('test "$actual_sha" = "$EXPECTED_SHA"'));
    assert.match(script, /printf .*"\$actual_sha"/);
    assert.doesNotMatch(script, /\$\{\{/);
    assert.ok(body.includes("pnpm/action-setup@v4.1.0\n        with: { version: 10.28.1, run_install: false }"));
    assert.ok(body.includes("actions/setup-node@v4.0.3\n        with: { node-version: 24.15.0, cache: pnpm }"));
    assert.ok(body.includes("run: pnpm install --frozen-lockfile\n"));
  }
});

test("web retains Playwright failure evidence with a pinned upload action", () => {
  const upload = jobs["web-shards"].slice(jobs["web-shards"].indexOf("      - name: Upload Playwright failure evidence"));
  assert.ok(jobs["web-shards"].indexOf("run: pnpm test:e2e") < jobs["web-shards"].indexOf(upload));
  assert.match(upload, /^        if: \$\{\{ failure\(\) \}\}$/m);
  assert.match(upload, /^        uses: actions\/upload-artifact@v4\.6\.2$/m);
  assert.ok(upload.includes("name: playwright-evidence-${{ matrix.shard }}-${{ github.run_attempt }}"));
  for (const path of ["apps/web/playwright-report/", "apps/web/test-results/"]) assert.ok(upload.includes(path));
  assert.match(upload, /^          retention-days: 14$/m);
  assert.match(upload, /^          if-no-files-found: warn$/m);
});

for (const [gate, dependencies] of Object.entries({
  checks: { ...resultEnv, V2_SEED: "v2-seed", PR_META: "pr-meta", PLAN: "plan" },
  quick: { CORE: "core", SECRETS: "secrets", DEPENDENCY_REVIEW: "dependency-review", PR_META: "pr-meta", PLAN: "plan" },
  core: { CORE_CHECKS: "core-checks", CORE_DB: "core-db", PLAN: "plan" },
  web: { WEB_SHARDS: "web-shards", PLAN: "plan" },
})) test(`the actual ${gate} aggregate shell fails closed for every dependency result`, () => {
  const body = jobs[gate];
  assert.match(body, new RegExp(`^    timeout-minutes: ${gate === "checks" || gate === "quick" ? 5 : 90}$`, "m"));
  assert.match(body, /^    if: \$\{\{ always\(\) \}\}$/m);
  const needs = body.match(/^    needs: \[([^\]]+)\]$/m)?.[1].split(",").map((name) => name.trim());
  assert.deepEqual(needs?.sort(), Object.values(dependencies).sort());
  for (const [envName, job] of Object.entries(dependencies)) {
    assert.ok(body.includes(`${envName}: \${{ needs.${job}.result }}`));
  }
  const script = runScript(body);
  // The checks gate also needs to know whether this run is a V2 run; here it is one.
  // Every gate reads the plan; here it asks for every heavy job.
  const scope = { ...planOutputs, ...(gate === "checks" ? { V2_SEED_REQUIRED: "true" } : {}),
    ...(gate === "checks" || gate === "quick" ? { PR_META_REQUIRED: "true" } : {}) };
  const success = { ...scope, ...Object.fromEntries(Object.keys(dependencies).map((name) => [name, "success"])) };
  function execute(env) {
    const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-u", "-o", "pipefail", "-c", script], { env, encoding: "utf8" });
    assert.ifError(result.error);
    return result;
  }
  const passing = execute(success);
  assert.equal(passing.status, 0, passing.stderr);
  for (const job of Object.values(dependencies)) assert.ok(passing.stdout.includes(`${job}: success`));
  for (const name of Object.keys(dependencies)) {
    for (const value of ["failure", "cancelled", "skipped", "", "Success", "success "]) {
      const env = { ...success, [name]: value };
      const result = execute(env);
      assert.equal(result.status, 1, `${name}=${JSON.stringify(value)}: ${result.stderr}`);
      for (const [variable, job] of Object.entries(dependencies)) assert.ok(result.stdout.includes(`${job}: ${env[variable]}`));
    }
    const missing = { ...success };
    delete missing[name];
    assert.equal(execute(missing).status, 1, `${name} absent`);
  }
  assert.equal(execute(scope).status, 1, "all results absent");
  assert.equal(execute({}).status, 1, "all results and scope absent");
});

// Every pull request on V2 code runs the seed suite, stacked piece and train PRs included.
const v2Scope = "github.event_name == 'pull_request' || github.event_name == 'push' && github.ref == 'refs/heads/v2/main'";

test("v2-seed runs the V2 seed suite for every V2 pull request and v2/main push the plan allows", () => {
  const body = jobs["v2-seed"];
  // About 464 tests; 120 minutes cut it off on busy hosted runners (13 Dec 2026).
  assert.match(body, /^    timeout-minutes: 300$/m);
  // Merge-speed fix 2 (13 Dec 2026): the seed suite (one run) and the Q104B journey run side by side.
  assert.match(body, /^      fail-fast: false$/m);
  assert.ok(body.includes('        part: ["seed", "journey"]\n'));
  assert.ok(body.includes("      SEED_PART: ${{ matrix.part }}\n"));
  assert.ok(body.includes(`    if: \${{ needs.plan.outputs.run_seed == 'true' && (${v2Scope}) }}\n`));
  assert.ok(jobs.checks.includes(`          V2_SEED_REQUIRED: \${{ ${v2Scope} }}\n`));
  assert.ok(workflow.includes("  push:\n    branches: [main, v2/main]\n"));
  assert.match(body, /^    needs: \[plan\]$/m);
  // Pinned like web: the V2 browser journeys need a Playwright Chromium build for the runner image.
  assert.ok(body.includes("    runs-on: ubuntu-24.04\n"));
  assert.ok(body.includes("actions/checkout@v4.2.2\n        with: { fetch-depth: 0, persist-credentials: false }\n      - name: Verify the candidate SHA\n"));
  assert.ok(body.includes("pnpm/action-setup@v4.1.0\n        with: { version: 10.28.1, run_install: false }"));
  assert.ok(body.includes("actions/setup-node@v4.0.3\n        with: { node-version: 24.15.0, cache: pnpm }"));
  assert.ok(body.includes("run: pnpm install --frozen-lockfile\n"));
  const script = body.slice(body.indexOf("      - name: Run the V2 seed suite"));
  assert.ok(script.includes('"JOBGUARD_V2_BACKEND=embedded"'));
  assert.ok(script.includes("setsid node tools/v2/start.mjs"));
  assert.ok(script.includes('"${clean[@]}" JOBGUARD_ENV=synthetic_demo node --test tools/v2/seed.integration.test.mjs'));
  assert.doesNotMatch(script, /V2_SEED_SHARD/);
  // The journey part exits early unless it is a v2/main push or a full-ci PR; it never runs the seed suite.
  assert.ok(script.includes('if [ "$SEED_PART" = "journey" ] && [ "$RUN_JOURNEY" != "true" ]; then'));
  assert.ok(script.includes("node --test tools/v2/quote-to-paid.browser.test.mjs"));
  assert.ok(script.includes("clean=(env -i "));
  assert.ok(script.includes('"${clean[@]}" V2_TEST_ORIGIN=http://127.0.0.1:3400 V2_TEST_LOOPBACK=1 node --test tools/v2/prices.browser.test.mjs'));
  assert.doesNotMatch(script, /\$\{\{|DATABASE_URL|JOBGUARD_V2_BACKEND=docker|continue-on-error/);
});

test("the checks gate requires v2-seed success on V2 runs and a skip everywhere else", () => {
  const script = runScript(jobs.checks);
  const passing = { ...planOutputs, PLAN: "success", PR_META: "success", PR_META_REQUIRED: "true", ...Object.fromEntries(Object.keys(resultEnv).map((name) => [name, "success"])) };
  const execute = (env) => spawnSync("bash", ["--noprofile", "--norc", "-e", "-u", "-o", "pipefail", "-c", script], { env, encoding: "utf8" }).status;
  assert.equal(execute({ ...passing, V2_SEED_REQUIRED: "false", V2_SEED: "skipped" }), 0, "main and other runs skip v2-seed");
  // A V2 run whose plan found nothing the seed suite covers must have skipped it, and nothing else.
  assert.equal(execute({ ...passing, RUN_SEED: "false", V2_SEED_REQUIRED: "true", V2_SEED: "skipped" }), 0, "planned seed skip");
  for (const value of ["success", "failure", "cancelled", ""]) {
    assert.equal(execute({ ...passing, RUN_SEED: "false", V2_SEED_REQUIRED: "true", V2_SEED: value }), 1, `planned skip with v2-seed=${JSON.stringify(value)}`);
  }
  for (const runSeed of ["", "True", "1"]) {
    assert.equal(execute({ ...passing, RUN_SEED: runSeed, V2_SEED_REQUIRED: "true", V2_SEED: "success" }), 1, `run seed ${JSON.stringify(runSeed)}`);
  }
  for (const value of ["success", "failure", "cancelled", "", "Skipped"]) {
    assert.equal(execute({ ...passing, V2_SEED_REQUIRED: "false", V2_SEED: value }), 1, `non-V2 run with v2-seed=${JSON.stringify(value)}`);
  }
  for (const required of ["", "True", "1", "yes"]) {
    assert.equal(execute({ ...passing, V2_SEED_REQUIRED: required, V2_SEED: "success" }), 1, `scope ${JSON.stringify(required)}`);
    assert.equal(execute({ ...passing, V2_SEED_REQUIRED: required, V2_SEED: "skipped" }), 1, `scope ${JSON.stringify(required)}`);
  }
  assert.equal(execute({ ...passing, V2_SEED: "skipped" }), 1, "scope absent");
});

test("only superseded PR runs cancel; main never cancels in progress", () => {
  assert.ok(workflow.includes("group: ci-${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}"));
  assert.ok(workflow.includes("cancel-in-progress: ${{ github.event_name == 'pull_request' }}"));
});

test("DB and browser matrices cover every shard without fail-fast or test selection", () => {
  for (const [name, count] of [["core-db", 4], ["web-shards", 6]]) {
    assert.match(jobs[name], /^      fail-fast: false$/m);
    const shards = jobs[name].match(/^        shard: \[([^\]]+)\]$/m)?.[1].split(",").map(Number);
    assert.deepEqual(shards, Array.from({ length: count }, (_, i) => i + 1));
    const commands = [...jobs[name].matchAll(/^      (?:- run:|  run:) (.*--shard=.*)$/gm)].map(([, command]) => command);
    assert.deepEqual(commands, [name === "core-db"
      ? `pnpm --filter @jobguard/db test --shard=\${{ matrix.shard }}/${count}`
      : `pnpm test:e2e --shard=\${{ matrix.shard }}/${count}`]);
  }
  const root = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  assert.equal(root.scripts.test, "node --test tools/*.test.mjs && turbo run test");
  assert.ok(jobs["core-checks"].includes("run: node --test tools/*.test.mjs\n"));
  assert.ok(jobs["core-checks"].includes("run: pnpm exec turbo run test --filter='!@jobguard/db'\n"));
  assert.ok(jobs["core-db"].includes("run: pnpm exec turbo run build --filter=@jobguard/api...\n"));
  assert.ok(jobs["core-db"].includes("run: pnpm --filter @jobguard/db test --shard=${{ matrix.shard }}/4\n"));
  const db = JSON.parse(readFileSync(new URL("../packages/db/package.json", import.meta.url)));
  assert.equal(db.scripts.test, "vitest run --passWithNoTests --maxWorkers=1");
  const playwright = readFileSync(new URL("../apps/web/playwright.config.ts", import.meta.url), "utf8");
  assert.match(playwright, /fullyParallel: true/);
  assert.match(playwright, /retries: 0/);
  assert.match(playwright, /workers: 1/);
  for (const project of ["mobile-360", "desktop"]) assert.ok(playwright.includes(`name: "${project}"`));
});


test("each DB and browser shard builds its workspace prerequisites before testing", () => {
  const commands = {
    "core-db": ["pnpm exec turbo run build --filter=@jobguard/api...", "pnpm --filter @jobguard/db test --shard=${{ matrix.shard }}/4"],
    "web-shards": ["pnpm build", "pnpm test:e2e --shard=${{ matrix.shard }}/6"],
  };
  for (const [job, [build, runTests]] of Object.entries(commands)) {
    const steps = jobs[job].split(/^      - /m).slice(1);
    const installIndex = steps.findIndex((step) => step.startsWith("run: pnpm install --frozen-lockfile\n"));
    const buildIndex = steps.findIndex((step) => step.startsWith(`run: ${build}\n`));
    const testIndex = steps.findIndex((step) => step.includes(`run: ${runTests}\n`));
    assert.ok(installIndex >= 0 && buildIndex > installIndex && testIndex > buildIndex, `${job}: install, build, then test`);
    assert.doesNotMatch(steps[buildIndex], /if:|continue-on-error/);
  }

  // Compare actual Turbo graphs so a narrowed shard build cannot silently drop
  // any prerequisite that the original unpartitioned root test command built.
  function plan(args) {
    const result = spawnSync(fileURLToPath(new URL("../node_modules/.bin/turbo", import.meta.url)), ["run", ...args, "--dry=json"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).tasks.filter((task) => task.task === "build")
      .map(({ taskId, command, dependencies }) => ({ taskId, command, dependencies: [...dependencies].sort() }))
      .sort((a, b) => a.taskId.localeCompare(b.taskId));
  }
  const original = plan(["test"]);
  assert.ok(original.some((task) => task.taskId === "@jobguard/api#build"));
  assert.ok(original.some((task) => task.taskId === "@jobguard/ai#build"));
  assert.deepEqual(plan(["build", "--filter=@jobguard/api..."]), original);
  const browser = plan(["build"]);
  assert.deepEqual(browser.filter((task) => task.taskId !== "@jobguard/web#build"), original);
  assert.ok(browser.some((task) => task.taskId === "@jobguard/web#build"));
});

test("no job uses a self-hosted runner, and the plan job only reads event data through env", () => {
  for (const file of ["ci.yml", "cloudflare-build.yml"]) {
    const text = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(text, /CI_MAC_RUNNER|self-hosted/, file);
  }
  for (const name of ["plan", "core", "checks", "dependency-review", "core-checks", "core-db", "secrets"]) {
    assert.match(jobs[name], /^    runs-on: ubuntu-latest$/m, name);
  }
  assert.match(jobs["v2-seed"], /^    runs-on: ubuntu-24\.04$/m, "v2-seed");
  assert.ok(jobs.plan.includes("        run: node tools/ci-plan.mjs\n"));
  assert.ok(jobs.plan.includes("PR_DRAFT: ${{ github.event.pull_request.draft }}"));
  assert.doesNotMatch(jobs.plan, /^      - run: .*\$\{\{/m);
});

test("every gate fails a draft (quick) run and any unknown plan, even when every result is success", () => {
  for (const [gate, results] of Object.entries({
    checks: { ...Object.fromEntries(Object.keys(resultEnv).map((name) => [name, "success"])), V2_SEED: "success", V2_SEED_REQUIRED: "true", PR_META: "success", PR_META_REQUIRED: "true" },
    quick: { CORE: "success", SECRETS: "success", DEPENDENCY_REVIEW: "success", PR_META: "success", PR_META_REQUIRED: "true" },
    core: { CORE_CHECKS: "success", CORE_DB: "success" },
    web: { WEB_SHARDS: "success" },
  })) {
    const script = runScript(jobs[gate]);
    const execute = (env) => spawnSync("bash", ["--noprofile", "--norc", "-e", "-u", "-o", "pipefail", "-c", script], { env, encoding: "utf8" });
    const base = { ...planOutputs, PLAN: "success", ...results };
    assert.equal(execute(base).status, 0, `${gate} passes a full plan`);
    for (const mode of ["quick", "", "Full", "partial"]) {
      const result = execute({ ...base, MODE: mode });
      assert.equal(result.status, 1, `${gate} mode=${JSON.stringify(mode)}`);
      if (mode === "quick") assert.match(result.stderr, /quick checks only/);
    }
  }
  // A planned DB or browser skip passes only when the shards really were skipped.
  const core = runScript(jobs.core);
  const run = (env) => spawnSync("bash", ["--noprofile", "--norc", "-e", "-u", "-o", "pipefail", "-c", core], { env, encoding: "utf8" }).status;
  const ok = { ...planOutputs, MODE: "docs", PLAN: "success", CORE_CHECKS: "success" };
  assert.equal(run({ ...ok, RUN_DB: "false", CORE_DB: "skipped" }), 0);
  for (const value of ["success", "failure", "cancelled", ""]) assert.equal(run({ ...ok, RUN_DB: "false", CORE_DB: value }), 1, value);
  assert.equal(run({ ...ok, RUN_DB: "true", CORE_DB: "skipped" }), 1);
  assert.equal(run({ ...ok, RUN_DB: "", CORE_DB: "skipped" }), 1);
});

test("faster build plan: routine runs pass core and quick but fail web and checks; proven pushes pass every gate", () => {
  const gate = (name, env) => spawnSync("bash", ["--noprofile", "--norc", "-e", "-u", "-o", "pipefail", "-c", runScript(jobs[name])], { env, encoding: "utf8" });
  const routine = { MODE: "ready-quick", RUN_DB: "true", RUN_WEB: "false", RUN_SEED: "false", PLAN: "success" };
  assert.equal(gate("core", { ...routine, CORE_CHECKS: "success", CORE_DB: "success" }).status, 0);
  assert.equal(gate("quick", { ...routine, CORE: "success", SECRETS: "success", DEPENDENCY_REVIEW: "success", PR_META: "success", PR_META_REQUIRED: "true" }).status, 0);
  const web = gate("web", { ...routine, WEB_SHARDS: "skipped" });
  assert.equal(web.status, 1);
  assert.match(web.stderr, /^Nothing is wrong\. This lands in a batch\./u);
  const checks = gate("checks", { ...routine, CORE: "success", WEB: "success", SECRETS: "success", DEPENDENCY_REVIEW: "success",
    V2_SEED: "skipped", V2_SEED_REQUIRED: "true", PR_META: "success", PR_META_REQUIRED: "true" });
  assert.equal(checks.status, 1);
  assert.match(checks.stderr, /^Nothing is wrong\. This lands in a batch\./u);
  const proven = { MODE: "proven", RUN_DB: "false", RUN_WEB: "false", RUN_SEED: "false", PLAN: "success" };
  assert.equal(gate("core", { ...proven, CORE_CHECKS: "success", CORE_DB: "skipped" }).status, 0);
  assert.equal(gate("web", { ...proven, WEB_SHARDS: "skipped" }).status, 0);
  assert.equal(gate("checks", { ...proven, CORE: "success", WEB: "success", SECRETS: "success", DEPENDENCY_REVIEW: "success",
    V2_SEED: "skipped", V2_SEED_REQUIRED: "true", PR_META: "skipped", PR_META_REQUIRED: "false" }).status, 0);
  // A proven push that still ran a heavy suite, or a pull request that skipped pr-meta, fails closed.
  assert.equal(gate("core", { ...proven, CORE_CHECKS: "success", CORE_DB: "success" }).status, 1);
  assert.equal(gate("quick", { ...routine, CORE: "success", SECRETS: "success", DEPENDENCY_REVIEW: "success", PR_META: "skipped", PR_META_REQUIRED: "true" }).status, 1);
});

test("faster build plan: the plan reads PR data only through env, full-proof follows only a full green run, pr-meta only on PRs", () => {
  for (const line of ["PR_HEAD_REF: ${{ github.event.pull_request.head.ref }}", "PR_TITLE: ${{ github.event.pull_request.title }}",
    "PR_BODY: ${{ github.event.pull_request.body }}", "GITHUB_TOKEN: ${{ github.token }}"]) assert.ok(jobs.plan.includes(line), line);
  assert.ok(jobs.plan.includes("    permissions: { contents: read, pull-requests: read, checks: read }\n"));
  assert.ok(jobs["full-proof"].includes("    needs: [plan, checks]\n"));
  assert.ok(jobs["full-proof"].includes("    if: ${{ always() && needs.plan.outputs.mode == 'full' && needs.checks.result == 'success' }}\n"));
  assert.ok(jobs["pr-meta"].includes("    if: ${{ github.event_name == 'pull_request' }}\n"));
  assert.doesNotMatch(jobs["pr-meta"], /^        run: .*\$\{\{/mu);
  assert.ok(runScript(jobs["pr-meta"]).includes("node tools/pr-meta.mjs"));
});

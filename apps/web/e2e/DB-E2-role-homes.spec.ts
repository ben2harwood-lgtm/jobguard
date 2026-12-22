import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { seedActiveContractorAgreement } from "../../../packages/db/test/contractor-agreement-test-fixture";
import { E2E_ADMIN_DATABASE_URL, E2E_RUNTIME_URL } from "./global-setup";

// DB-E2 and DB-E5 against the real server and database. Only the finance figures below use a transport fixture.
test.setTimeout(240_000);
const nativeImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<typeof import("@jobguard/db")>;
const shots = process.env.DB_E_SHOTS;
async function audit(page: Page, screen: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), `${screen}: WCAG 2.2 AA violations`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${screen}: no sideways scrolling`).toBe(true);
  if (shots) await page.screenshot({ path: `${shots}/${test.info().project.name}-${screen}.png`, fullPage: true });
}

/** One generated firm with a real signed-in session for each role, through the existing invite command. */
async function firm(roles: readonly string[]) {
  const db = await nativeImport(pathToFileURL(join(process.cwd(), "../../packages/db/dist/index.js")).href);
  const admin = new Pool({ connectionString: E2E_ADMIN_DATABASE_URL, max: 1 }), runtime = new Pool({ connectionString: E2E_RUNTIME_URL, max: 2 });
  try {
    const contractors = new db.ContractorRepository(runtime), owner = await contractors.startPractice(crypto.randomUUID());
    await seedActiveContractorAgreement(admin, owner.tenantId);
    const demo = await db.prepareWorkOrderDemo(runtime, owner, { siteCount: 1 });
    const sessions: Record<string, string> = {};
    for (const role of roles) {
      let member = role === "owner" ? owner.membershipId : demo.operativeMembershipId;
      if (role !== "owner" && role !== "operative") {
        const view = await contractors.query(owner, { version: "contractor-query.v1", tenantId: owner.tenantId, resource: "organisation" });
        const client = role === "client_approver";
        member = (await contractors.command(owner, { version: "contractor-command.v1", environment: "synthetic_demo", commandId: crypto.randomUUID(), id: crypto.randomUUID(), expectedRevision: view.revision,
          kind: "member.invite", role, email: `${role.replace("_", "-")}@fictional.invalid`, scope: client ? { kind: "client", id: demo.clientId } : { kind: "tenant", id: owner.tenantId }, clientId: client ? demo.clientId : null, contractId: null })).id;
      }
      const user = (await admin.query("SELECT identity_user_id FROM app.membership WHERE tenant_id=$1 AND id=$2", [owner.tenantId, member])).rows[0]!.identity_user_id;
      const token = crypto.randomUUID();
      await admin.query("INSERT INTO control_plane.contractor_practice_session(session_id,tenant_id,membership_id,identity_user_id,session_digest,created_at,expires_at) VALUES($1,$2,$3,$4,$5,clock_timestamp(),clock_timestamp()+interval '6 days')",
        [crypto.randomUUID(), owner.tenantId, member, user, createHash("sha256").update(token).digest("hex")]);
      sessions[role] = token;
    }
    return sessions;
  } finally { await runtime.end(); await admin.end(); }
}
const signIn = (page: Page, session: string) => page.context().addCookies([{ name: "jg_session", value: session, url: "http://127.0.0.1:3000", httpOnly: true, sameSite: "Lax" }]);

test("each role opens on its own home, and nobody is offered a home that is not theirs", async ({ page }) => {
  const first: Record<string, RegExp | null> = {
    owner: /^Portfolio/, admin: /^Branches, teams and people/,
    surveyor: /^Price, check and approve extras/, read_only: /^Portfolio/, client_approver: null,
  };
  const sessions = await firm([...Object.keys(first), "commercial_manager", "supervisor", "operative", "finance"]);
  const main = page.getByRole("main");
  for (const [role, link] of Object.entries(first)) {
    await signIn(page, sessions[role]!);
    await page.goto("/office");
    if (link === null) {
      await expect(main.getByRole("heading", { level: 1, name: "Your approvals come by email." }), role).toBeVisible();
      await expect(page.getByRole("link")).toHaveCount(0);
      await expect(page.getByRole("navigation", { name: "Office" })).toHaveCount(0);
    } else {
      await expect(main.getByRole("heading", { level: 1, name: "Home", exact: true }), role).toBeVisible();
      await expect(main.getByRole("link").first(), role).toHaveAccessibleName(link);
      // Extras is in the menu only for a role the server lets read the work list.
      const mayRead = (await page.request.get("/api/contractor/extra-work-list")).status() !== 403;
      await expect(page.getByRole("navigation", { name: "Office" }).getByRole("link"), role).toHaveText(mayRead ? ["Home", "Extras", "Reports", "Setup"] : ["Home", "Reports", "Setup"]);
    }
    await audit(page, `home-${role}`);
  }
  // A role with a built home goes straight to it, and that home lets it in.
  for (const [role, home] of [["commercial_manager", "/office/supervisor"], ["supervisor", "/office/supervisor"], ["operative", "/office/phone"]] as const) {
    await signIn(page, sessions[role]!);
    await page.goto("/office");
    await expect(page, role).toHaveURL(new RegExp(`${home}$`, "u"));
    await expect(page.getByRole("heading", { level: 1 }), role).toBeVisible();
    await expect(page.getByText(/You don.t have access/u), role).toHaveCount(0);
    await audit(page, `home-${role}`);
  }
  // A new firm has nothing to bill, and both real reads answered, so finance is told so.
  await signIn(page, sessions.finance!);
  await page.goto("/office");
  await expect(main.getByRole("heading", { level: 1, name: "Nothing is waiting on you." })).toBeVisible();
  await audit(page, "home-finance-nothing");
});

test("the finance home lists its work, opens a job and never hides a failed read", async ({ page }) => {
  await signIn(page, (await firm(["finance"])).finance!);
  const item = (state: string, job: number, approvedNetPence: number | null, balance: string | null = null) => ({ jobId: `00000000-0000-4000-8000-00000000000${job}`, orderReference: `WO-DEMO-00${job}`, state,
    approvedNetPence, onClientOrder: false, balance: balance && { numerator: balance, denominator: "1" } });
  const items = [item("approved_not_exported", 1, 8640), item("approved_not_exported", 1, 12000), item("approved_not_exported", 2, 32200), item("approved_not_exported", 3, null),
    item("exported_not_billed", 1, 9500), item("billed_not_paid", 2, 24000, "24000"), item("part_paid", 3, 18000, "9000")];
  const part = (count: number) => ({ count, more: false, rows: [] });
  let failing = true;
  await page.route("**/api/contractor/extra-work-list", route => route.fulfill({ json: { version: "extra-work-list.v1", items, unreadable: [] } }));
  await page.route("**/api/contractor/connector-exceptions", route => failing ? route.fulfill({ status: 503, json: { code: "DATABASE_UNAVAILABLE" } })
    : route.fulfill({ json: { version: "connector-exceptions.v2", billingHeld: part(1), quarantine: part(1), deliveries: part(0), inboundRejected: part(0) } }));
  await page.goto("/office");
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 1, name: "3 things to finish." })).toBeVisible();
  await expect(main.getByRole("status")).toContainText("Some of your work couldn’t be loaded, so there may be more.");
  await audit(page, "home-finance-part-failed");
  failing = false;
  await main.getByRole("button", { name: "Try again" }).click();
  await expect(main.getByRole("heading", { level: 1, name: "4 things to finish." })).toBeVisible();
  await expect(main.getByText("4 approved extras, at least £528.40.")).toBeVisible();
  await expect(main.getByText("The amount for 1 extra isn’t known.")).toBeVisible();
  await expect(main.getByText("2 billed extras worth £330.00 are waiting for a payment.")).toBeVisible();
  await audit(page, "home-finance");
  // Keyboard only, from the page to a job.
  await main.getByRole("button", { name: "Choose a job: Send approved extras to billing" }).focus();
  await page.keyboard.press("Enter");
  const jobs = main.getByRole("list", { name: "Jobs: Send approved extras to billing" });
  await expect(jobs.getByRole("link")).toHaveText([/^WO-DEMO-0021 extra, £322\.00/u, /^WO-DEMO-0012 extras, £206\.40/u, /^WO-DEMO-0031 extra/u]);
  await expect(jobs.getByRole("link").first()).toHaveAttribute("href", "/contractor/jobs/00000000-0000-4000-8000-000000000002/billing");
  await page.keyboard.press("Tab");
  await expect(jobs.getByRole("link").first()).toBeFocused();
  await audit(page, "home-finance-jobs");
  await expect(main.getByRole("link", { name: "See why" })).toHaveAttribute("href", "/contractor/connector-exceptions");
});

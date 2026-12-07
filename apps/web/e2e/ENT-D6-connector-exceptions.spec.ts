import { expect, test, type Page } from "@playwright/test";

// EP-D6 browser journey (LATER P2 on #1221): role visibility, acknowledge, reload persistence and refused
// submits on the connector exceptions screen, plus the F8 accessibility checks (WCAG 2.2 AA rules axe can
// test, Tab reach, visible focus). Browser transport fixture only: who may see or acknowledge is decided in
// the database (packages/db/test/connector-exceptions.integration.test.ts). Fictional data throughout.
const wcag = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
async function audit(page: Page, screen: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  const results = await new AxeBuilder({ page }).withTags(wcag).analyze();
  await test.info().attach(`axe-${screen}`, { body: JSON.stringify(results.violations, null, 2), contentType: "application/json" });
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), `${screen}: WCAG 2.2 AA violations`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${screen}: no sideways scrolling`).toBe(true);
}
async function keyboard(page: Page, screen: string) {
  const expected = await page.locator("main").evaluate(root => [...root.querySelectorAll<HTMLElement>("a[href],button,select,input,textarea,[tabindex]:not([tabindex='-1'])")]
    .filter(node => node.getClientRects().length > 0 && !(node as HTMLButtonElement).disabled && getComputedStyle(node).visibility !== "hidden")
    .map((node, index) => { node.dataset.d6 = String(index); return String(index); }));
  await page.evaluate(() => { const start = document.createElement("span"); start.tabIndex = -1; start.dataset.d6Start = ""; document.body.prepend(start); start.focus(); });
  expect(expected.length, `${screen}: controls to reach`).toBeGreaterThan(0);
  const reached: string[] = [], unringed: string[] = [];
  for (let presses = 0; presses < expected.length + 40 && reached.length < expected.length; presses++) {
    await page.keyboard.press("Tab");
    const focus = await page.evaluate(() => {
      const node = document.activeElement as HTMLElement | null;
      if (!node?.dataset.d6) return null;
      const style = getComputedStyle(node);
      return { id: node.dataset.d6, ring: (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) || style.boxShadow !== "none", name: node.textContent?.trim() || node.tagName };
    });
    if (focus && !reached.includes(focus.id)) { reached.push(focus.id); if (!focus.ring) unringed.push(focus.name); }
  }
  expect(reached, `${screen}: every control reached by Tab, in order`).toEqual(expected);
  expect(unringed, `${screen}: focus is visible on every control`).toEqual([]);
  await page.evaluate(() => { document.querySelectorAll<HTMLElement>("[data-d6]").forEach(node => delete node.dataset.d6); document.querySelector("[data-d6-start]")?.remove(); });
}

const id = (n: number) => `01960000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const binding = id(1), binding2 = id(9), unlisted = id(10), job = id(2), quarantineId = id(3), deliveryId = id(4), member = id(5);
const empty = { count: 0, more: false, rows: [] };
const at = "2026-12-06T09:00:00.000Z";
const quarantineRow = { quarantineId, jobId: job, contractId: id(6), factId: id(7), reason: "INVOICE_REQUIRED", recordedAt: at };
const deliveryRow = { deliveryId, jobId: job, batchId: id(8), status: "dead_letter", problem: "dead_letter", nextStep: "reconcile", updatedAt: at };

type Answer = { status: number; json: object };
/** A stateful fake of the one route: an accepted ack moves the row to "Acknowledged" for every later read, as the database does. */
async function screen(page: Page, role: "finance" | "admin" | "owner", answers: Answer[] = []) {
  type Ack = { kind: "quarantine" | "delivery"; target: string; problem: string | null } | { kind: "inbound_rejection"; namespace: string; eventId: string };
  const acks: Ack[] = [];
  const posts: unknown[] = [];
  await page.route("**/api/contractor/practice/acting-as", route => route.fulfill({ json: { state: "owner" } }));
  await page.route("**/api/contractor/connector-exceptions", async route => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { kind: "quarantine" | "delivery"; target: string; commandId: string } | { version: "connector-exception-inbound-ack.v1"; namespace: string; eventId: string; commandId: string };
      posts.push(body);
      const answer = answers.shift();
      if (answer) return route.fulfill({ status: answer.status, json: answer.json });
      if ("namespace" in body) {
        acks.push({ kind: "inbound_rejection", namespace: body.namespace, eventId: body.eventId });
        return route.fulfill({ json: { version: "connector-exception-inbound-ack.v1", ackId: id(100 + acks.length), namespace: body.namespace, eventId: body.eventId, recordedAt: at, replayed: false } });
      }
      acks.push({ kind: body.kind, target: body.target, problem: body.kind === "delivery" ? "dead_letter" : null });
      return route.fulfill({ json: { version: "connector-exception-ack.v1", ackId: id(100 + acks.length), kind: body.kind, target: body.target, recordedAt: at, replayed: false } });
    }
    const cleared = (kind: string, target: string) => acks.some(a => a.kind === kind && "target" in a && a.target === target);
    const inbound = [{ bindingId: binding2, namespace: "fictional-erp-two", eventId: "evt-rejected-1", subject: "export-7", revision: 2, receivedAt: at }]
      .filter(r => !acks.some(a => a.kind === "inbound_rejection" && a.namespace === r.namespace && a.eventId === r.eventId));
    const finance = role === "finance", wide = role === "owner" || role === "admin"; // contract: sync, staged, refusedIntake = owner/admin
    const quarantine = [quarantineRow].filter(r => !cleared("quarantine", r.quarantineId));
    const deliveries = [deliveryRow].filter(r => !cleared("delivery", r.deliveryId));
    return route.fulfill({ json: {
      version: "connector-exceptions.v2", environment: "synthetic_demo",
      sync: !wide ? null : { count: 2, more: false, rows: [{ bindingId: binding, namespace: "fictional-erp", expiresAt: "2027-01-31T00:00:00.000Z", revokedAt: null, lastEvent: { eventId: "evt-1", kind: "work_order", receivedAt: at } },
        { bindingId: binding2, namespace: "fictional-erp-two", expiresAt: "2027-01-31T00:00:00.000Z", revokedAt: null, lastEvent: null }] },
      staged: wide ? { count: 1, more: false, rows: [{ bindingId: binding, namespace: "fictional-erp", eventId: "evt-2", kind: "work_order", subject: "WO-7", revision: 1, receivedAt: at }] } : null,
      billingHeld: finance ? empty : null,
      quarantine: finance ? { count: quarantine.length, more: false, rows: quarantine } : null,
      deliveries: finance ? { count: deliveries.length, more: false, rows: deliveries } : null,
      cleared: finance ? { count: acks.length, more: false, rows: acks.map((a, i) => a.kind === "inbound_rejection"
        ? { ackId: id(101 + i), kind: a.kind, target: null, namespace: a.namespace, eventId: a.eventId, clearedProblem: null, actorMembershipId: member, recordedAt: at }
        : { ackId: id(101 + i), kind: a.kind, target: a.target, namespace: null, eventId: null, clearedProblem: a.problem, actorMembershipId: member, recordedAt: at }) } : null,
      // D6b: the refused-intake log is owner/admin only; rejected finance reports are finance only.
      refusedIntake: wide ? { count: 3, more: false,
        rows: [{ bindingId: binding, transport: "push_webhook", reason: "SIGNATURE_INVALID", eventId: "evt-refused-1", receivedAt: at },
          { bindingId: binding2, transport: "machine", reason: "AUTHORITY_MISMATCH", eventId: null, receivedAt: at },
          { bindingId: unlisted, transport: "push_api", reason: "SIGNATURE_INVALID", eventId: null, receivedAt: at }],
        overflow: [{ bindingId: binding2, day: "2026-12-05", reason: "SIGNATURE_INVALID", count: 3 }] } : null,
      inboundRejected: finance ? { count: inbound.length, more: false, rows: inbound } : null,
    } });
  });
  await page.goto("/contractor/connector-exceptions");
  await expect(page.getByRole("status")).toHaveText("Connector exceptions loaded");
  return { posts };
}
const section = (page: Page, name: string) => page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name, exact: true }) });

test("a tenant-wide admin sees connections, staged events and refused attempts but not the finance lists, and the screen passes the accessibility checks", async ({ page }) => {
  await screen(page, "admin");
  await expect(section(page, "Connections")).toContainText("fictional-erp");
  await expect(section(page, "Waiting to be promoted")).toContainText("Work order WO-7");
  await expect(page.getByRole("link", { name: "Open staged events to promote them" })).toBeVisible();
  for (const name of ["Billing held", "Billing quarantine", "Finance deliveries needing attention", "Acknowledged", "Rejected by the finance system"])
    await expect(section(page, name)).toContainText("Not shown for your role.");
  await expect(section(page, "Refused connector attempts (last 7 days)")).toContainText("3 in total");
  await expect(page.getByRole("button", { name: "Acknowledge" })).toHaveCount(0);
  await audit(page, "d6-admin");
  await keyboard(page, "d6-admin"); // covers the promotions link
});

test("finance acknowledges a delivery with a reason; it moves to Acknowledged and stays there after reload", async ({ page }) => {
  const { posts } = await screen(page, "finance");
  await audit(page, "d6-finance");
  for (const name of ["Connections", "Waiting to be promoted", "Refused connector attempts (last 7 days)"])
    await expect(section(page, name)).toContainText("Not shown for your role.");
  const delivery = section(page, "Finance deliveries needing attention");
  await expect(delivery).toContainText("Delivery gave up after its retries.");
  await expect(section(page, "Rejected by the finance system")).toContainText("Connection fictional-erp-two · report evt-rejected-1");
  await expect(delivery.getByRole("button", { name: "Acknowledge" })).toBeDisabled();
  await delivery.getByLabel("Reason (stored only as a fingerprint)").fill("Checked the fictional ledger");
  await expect(delivery.getByRole("button", { name: "Acknowledge" })).toBeEnabled();
  await keyboard(page, "d6-finance"); // after a reason is filled, so an enabled Acknowledge is reached too
  await delivery.getByRole("button", { name: "Acknowledge" }).click();
  await expect(page.getByRole("status")).toHaveText("Acknowledgement recorded");
  await expect(delivery).toContainText("Nothing here.");
  await expect(section(page, "Acknowledged")).toContainText(`Delivery ${deliveryId}`);
  await expect(section(page, "Acknowledged")).toContainText("Cleared: Delivery gave up after its retries.");
  expect(posts).toEqual([expect.objectContaining({ version: "connector-exception-ack.v1", kind: "delivery", target: deliveryId, reason: "Checked the fictional ledger" })]);
  await page.reload();
  await expect(page.getByRole("status")).toHaveText("Connector exceptions loaded");
  await expect(section(page, "Finance deliveries needing attention")).toContainText("Nothing here.");
  await expect(section(page, "Acknowledged")).toContainText(`Delivery ${deliveryId}`);
  await expect(section(page, "Billing quarantine")).toContainText("A billing movement arrived before its invoice.");
});

test("finance acknowledges a rejected export report; Acknowledged names its connection as well as the report", async ({ page }) => {
  const { posts } = await screen(page, "finance");
  const rejected = section(page, "Rejected by the finance system");
  await rejected.getByLabel("Reason (stored only as a fingerprint)").fill("Re-sent in the fictional ledger");
  await rejected.getByRole("button", { name: "Acknowledge" }).click();
  await expect(page.getByRole("status")).toHaveText("Acknowledgement recorded");
  await expect(rejected).toContainText("Nothing here.");
  // #1255 Neon LATER: an event id alone is ambiguous across connections, so the row names both.
  await expect(section(page, "Acknowledged")).toContainText("Rejected export report evt-rejected-1 from connection fictional-erp-two");
  expect(posts).toEqual([expect.objectContaining({ version: "connector-exception-inbound-ack.v1", namespace: "fictional-erp-two", eventId: "evt-rejected-1", reason: "Re-sent in the fictional ledger" })]);
  await page.reload();
  await expect(page.getByRole("status")).toHaveText("Connector exceptions loaded");
  await expect(section(page, "Acknowledged")).toContainText("Rejected export report evt-rejected-1 from connection fictional-erp-two");
});

test("refused acknowledgements say why, keep the row, and a retry after a refusal reuses the same command", async ({ page }) => {
  const { posts } = await screen(page, "finance", [
    { status: 404, json: { version: "connector-exception-error.v1", code: "NOT_FOUND", recoverable: false } },
    { status: 409, json: { version: "connector-exception-error.v1", code: "ALREADY_CLEARED", recoverable: false } },
  ]);
  const quarantine = section(page, "Billing quarantine");
  await quarantine.getByLabel("Reason (stored only as a fingerprint)").fill("Fictional reason");
  await quarantine.getByRole("button", { name: "Acknowledge" }).click();
  await expect(page.getByRole("status")).toHaveText("Acknowledging needs a company-wide finance role.");
  await expect(quarantine).toContainText("A billing movement arrived before its invoice.");
  await quarantine.getByRole("button", { name: "Acknowledge" }).click();
  await expect(page.getByRole("status")).toHaveText("Someone has already acknowledged this.");
  const commands = (posts as Array<{ commandId: string }>).map(post => post.commandId);
  expect(commands).toHaveLength(2); expect(commands[1]).toBe(commands[0]);
  await audit(page, "d6-refused");
});

test("an owner sees refused connector attempts with a plain reason and the overflow count, and the screen passes the accessibility checks", async ({ page }) => {
  await screen(page, "owner");
  const refused = section(page, "Refused connector attempts (last 7 days)");
  await expect(refused).toContainText("3 in total");
  await expect(refused).toContainText("The sender's signing key doesn't match.");
  // Each refusal names its connection (#1252 Codex P2): namespace where visible, else the connection id.
  await expect(refused).toContainText("Connection fictional-erp · webhook · event evt-refused-1");
  await expect(refused).toContainText("Connection fictional-erp-two · machine connection");
  await expect(refused).toContainText(`Connection ${unlisted} · API push`);
  await expect(refused).toContainText("2026-12-05: 3 more not listed from connection fictional-erp-two");
  await expect(section(page, "Rejected by the finance system")).toContainText("Not shown for your role.");
  await audit(page, "d6b-owner");
});

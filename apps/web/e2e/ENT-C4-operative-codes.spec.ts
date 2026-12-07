import { expect, test, type Page } from "@playwright/test";

// EP-C4b browser journey: the owner adds an operative and sees the code once; issue, cancel and
// sign-out-everywhere; the operative types the code on a phone. Mocked transport only: owner-only
// authority, code hashing, rate limits and sessions are proved in packages/db/test/c4-operative-access
// and apps/api/src/auth/operative-access.test.ts. WCAG 2.2 AA axe checks and Tab reach as in F8.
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
    .map((node, index) => { node.dataset.c4 = String(index); return String(index); }));
  await page.evaluate(() => { const start = document.createElement("span"); start.tabIndex = -1; start.dataset.c4Start = ""; document.body.prepend(start); start.focus(); });
  expect(expected.length, `${screen}: controls to reach`).toBeGreaterThan(0);
  const reached: string[] = [], unringed: string[] = [];
  for (let presses = 0; presses < expected.length + 40 && reached.length < expected.length; presses++) {
    await page.keyboard.press("Tab");
    const focus = await page.evaluate(() => {
      const node = document.activeElement as HTMLElement | null;
      if (!node?.dataset.c4) return null;
      const style = getComputedStyle(node);
      return { id: node.dataset.c4, ring: (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) || style.boxShadow !== "none", name: node.textContent?.trim() || node.tagName };
    });
    if (focus && !reached.includes(focus.id)) { reached.push(focus.id); if (!focus.ring) unringed.push(focus.name); }
  }
  expect(reached, `${screen}: every control reached by Tab, in order`).toEqual(expected);
  expect(unringed, `${screen}: focus is visible on every control`).toEqual([]);
  await page.evaluate(() => { document.querySelectorAll<HTMLElement>("[data-c4]").forEach(node => delete node.dataset.c4); document.querySelector("[data-c4-start]")?.remove(); });
}

const tenant = "01960000-0000-4000-8000-0000000000c4", owner = "01960000-0000-4000-8000-0000000000a1";
const member = (n: number) => `01960000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const csrf = "fictional-csrf-token-000000000000";
const later = "2026-12-06T10:30:00.000Z", added = "2026-12-06T09:00:00.000Z";
type Op = { membershipId: string; displayName: string; addedAt: string; openCodeExpiresAt: string | null; lastSignInAt: string | null };

/** A stateful fake of the owner route: add/issue opens a code, cancel closes it, every answer re-read by the page. */
async function ownerScreen(page: Page, refuse?: string) {
  const operatives: Op[] = [{ membershipId: member(1), displayName: "Sam (fictional)", addedAt: added, openCodeExpiresAt: null, lastSignInAt: added }];
  const posts: Array<Record<string, unknown>> = [];
  let codes = 0;
  await page.route("**/api/auth/session", route => route.fulfill({ json: { version: "identity-session.v1", environment: "synthetic_demo",
    principal: { id: owner, sessionId: member(99) }, csrfToken: csrf, memberships: [{ id: owner, tenantId: tenant, role: "owner", name: "Fictional contractor" }] } }));
  await page.route("**/api/auth/operatives", async route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    expect(route.request().headers()["x-csrf-token"]).toBe(csrf);
    expect(body.requested_tenant_id).toBe(tenant);
    if (body.version !== "operative-roster-query.v1") posts.push(body);
    if (body.version === "operative-roster-query.v1") return route.fulfill({ json: { version: "operative-roster.v1", codesBlocked: false, operatives } });
    if (refuse) return route.fulfill({ status: 429, json: { code: refuse } });
    const code = `ABCD-EFGH-JKMN-PQR${codes}-TVWX`;
    if (body.version === "operative-add.v1" || body.action === "issue_code") codes++;
    if (body.version === "operative-add.v1") {
      const op = { membershipId: member(10 + codes), displayName: String(body.displayName), addedAt: later, openCodeExpiresAt: later, lastSignInAt: null };
      operatives.push(op);
      return route.fulfill({ json: { version: "operative-access-result.v1", membershipId: op.membershipId, codeId: member(50 + codes), expiresAt: later, auditId: member(70 + codes), code } });
    }
    const op = operatives.find(o => o.membershipId === body.membershipId)!;
    if (body.action === "issue_code") { op.openCodeExpiresAt = later; return route.fulfill({ json: { version: "operative-access-result.v1", membershipId: op.membershipId, codeId: member(50 + codes), expiresAt: later, auditId: member(70 + codes), code } }); }
    op.openCodeExpiresAt = null;
    return route.fulfill({ json: { version: "operative-access-result.v1", membershipId: op.membershipId, auditId: member(80 + codes) } });
  });
  await page.goto("/admin/contractor/operatives");
  await expect(page.getByRole("status").first()).toHaveText("Operatives loaded");
  return { posts };
}

test("the owner adds an operative and sees the code once; reload loses it; cancel and sign-out-everywhere confirm", async ({ page }) => {
  const { posts } = await ownerScreen(page);
  await audit(page, "c4-owner-roster");
  await keyboard(page, "c4-owner-roster");
  await page.getByLabel("Name shown to supervisors").fill("Alex (fictional)");
  await page.getByRole("button", { name: "Add and show code" }).click();
  await expect(page.getByRole("heading", { name: "Sign-in code for Alex (fictional)" })).toBeVisible();
  await expect(page.getByText("ABCD-EFGH-JKMN-PQR0-TVWX")).toBeFocused();
  await expect(page.getByText("Alex (fictional)").last()).toBeVisible();
  await audit(page, "c4-owner-code-shown");
  await page.getByRole("button", { name: "Cancel code for Alex (fictional)" }).click();
  await expect(page.getByRole("status").first()).toHaveText("Code cancelled for Alex (fictional).");
  await expect(page.getByText("ABCD-EFGH-JKMN-PQR0-TVWX")).toHaveCount(0);
  await page.getByRole("button", { name: "Issue a new code for Sam (fictional)" }).click();
  await expect(page.getByText("ABCD-EFGH-JKMN-PQR1-TVWX")).toBeVisible();
  await page.getByRole("button", { name: "Sign Sam (fictional) out everywhere" }).click();
  expect(posts.filter(p => p.action === "sign_out_everywhere")).toHaveLength(0); // first press only asks to confirm
  await page.getByRole("button", { name: "Confirm: sign Sam (fictional) out on every phone" }).click();
  await expect(page.getByRole("status").first()).toHaveText("Sam (fictional) is signed out on every phone.");
  expect(posts.map(p => p.version === "operative-add.v1" ? "add" : p.action)).toEqual(["add", "cancel_code", "issue_code", "sign_out_everywhere"]);
  await page.reload();
  await expect(page.getByRole("status").first()).toHaveText("Operatives loaded");
  await expect(page.getByText(/ABCD-EFGH/u)).toHaveCount(0); // a code is never kept in the browser
});

test("the owner sees a refusal in plain words", async ({ page }) => {
  await ownerScreen(page, "OPERATIVE_REISSUE_LIMIT");
  await page.getByRole("button", { name: "Issue a new code for Sam (fictional)" }).click();
  await expect(page.getByRole("status").first()).toHaveText("Too many codes today for this person. Try again tomorrow.");
});

test("an operative types a code on a phone: a wrong code explains itself, a right one signs in", async ({ page }) => {
  const sent: Array<{ body: unknown; csrf: string | undefined }> = [];
  await page.route("**/api/auth/session", route => route.fulfill({ status: 401, json: { code: "UNAUTHENTICATED" } }));
  await page.route("**/api/auth/operative-redeem", route => {
    const body = route.request().postDataJSON() as { code: string };
    sent.push({ body, csrf: route.request().headers()["x-csrf-token"] });
    return body.code === "abcd efgh jkmn pqrs tvwx"
      ? route.fulfill({ json: { version: "operative-signed-in.v1", environment: "synthetic_demo", csrfToken: csrf } })
      : route.fulfill({ status: 400, json: { code: "INVALID_CODE" } });
  });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/sign-in/operative");
  await audit(page, "c4-phone-redeem");
  await keyboard(page, "c4-phone-redeem");
  const input = page.getByLabel("Your sign-in code");
  await expect(input).toHaveAttribute("autocomplete", "one-time-code");
  await input.fill("WRONG-CODE");
  await page.getByRole("button", { name: "Sign in" }).click();
  const refusal = page.locator("#operative-code-error");
  await expect(refusal).toHaveText(/That code didn't work/u);
  await expect(refusal).toHaveAttribute("role", "alert");
  await expect(refusal).toBeFocused();
  await audit(page, "c4-phone-redeem-refused");
  await input.fill("abcd efgh jkmn pqrs tvwx");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("status")).toHaveText("You're signed in on this phone.");
  await expect(page.getByRole("link", { name: "Go to your jobs" })).toHaveAttribute("href", "/site/extra");
  expect(sent.map(s => s.csrf)).toEqual([undefined, undefined]); // no live session on this phone, so no CSRF token
  expect(sent[1]!.body).toEqual({ version: "operative-redeem.v1", code: "abcd efgh jkmn pqrs tvwx" });
});

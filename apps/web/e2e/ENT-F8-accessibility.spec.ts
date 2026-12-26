import { expect, test, type Page } from "@playwright/test";

// Enterprise R1 F8, automated half (ENTERPRISE-R1-PLAN.md section 6F): the office screens for approval,
// correction and reconciliation of extras, and the client's approval page, checked against WCAG 2.2 AA
// rules axe can test, plus keyboard reach and a visible focus ring. Browser transport fixture only:
// authority, tenancy and pricing stay with the database tests. This is not the human evaluation F8 also
// needs; that pass is recorded separately. Both configured widths (360 and 1280) run every case.
const wcag = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
async function audit(page: Page, screen: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  const results = await new AxeBuilder({ page }).withTags(wcag).analyze();
  await test.info().attach(`axe-${screen}`, { body: JSON.stringify(results.violations, null, 2), contentType: "application/json" });
  // The target is AA, so every violation of an A or AA rule fails, whatever impact axe gives it.
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), `${screen}: WCAG 2.2 AA violations`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${screen}: no sideways scrolling`).toBe(true);
}

// Every visible, enabled control in main is reached by Tab alone, in document order, and shows a focus ring
// that differs from its resting style (#1226 P3): an outline or box-shadow it always has does not count.
async function keyboard(page: Page, screen: string) {
  // Start from the top of the page: Tab begins after this unlisted anchor, which is removed after the sweep. It takes focus first,
  // so no control in main is focused while its resting style is read below (#1253 Neon LATER).
  await page.evaluate(() => { const start = document.createElement("span"); start.tabIndex = -1; start.dataset.f8Start = ""; document.body.prepend(start); start.focus(); });
  const expected = await page.locator("main").evaluate(root => [...root.querySelectorAll<HTMLElement>("a[href],button,select,input,textarea,[tabindex]:not([tabindex='-1'])")]
    .filter(node => node.getClientRects().length > 0 && !(node as HTMLButtonElement).disabled && getComputedStyle(node).visibility !== "hidden")
    .map((node, index) => {
      // The resting look, read while the node is not focused (the start anchor holds focus): a ring must change it.
      if (node === document.activeElement) throw new Error("F8 sweep: a control was still focused while its resting style was read");
      const style = getComputedStyle(node);
      node.dataset.f8 = String(index);
      node.dataset.f8Rest = JSON.stringify([style.outlineStyle, style.outlineWidth, style.outlineColor, style.boxShadow]);
      return String(index);
    }));
  expect(expected.length, `${screen}: controls to reach`).toBeGreaterThan(0);
  const reached: string[] = [], unringed: string[] = [];
  for (let presses = 0; presses < expected.length + 40 && reached.length < expected.length; presses++) {
    await page.keyboard.press("Tab");
    const focus = await page.evaluate(() => {
      const node = document.activeElement as HTMLElement | null;
      if (!node?.dataset.f8) return null;
      const style = getComputedStyle(node);
      const [restStyle, restWidth, restColor, restShadow] = JSON.parse(node.dataset.f8Rest ?? "[]") as string[];
      const outline = style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0
        && (style.outlineStyle !== restStyle || style.outlineWidth !== restWidth || style.outlineColor !== restColor);
      const shadow = style.boxShadow !== "none" && style.boxShadow !== restShadow;
      const ring = outline || shadow;
      return { id: node.dataset.f8, ring, name: node.getAttribute("aria-label") || node.textContent?.trim() || node.id };
    });
    if (focus && !reached.includes(focus.id)) { reached.push(focus.id); if (!focus.ring) unringed.push(focus.name); }
  }
  expect(reached, `${screen}: every control reached by Tab, in order`).toEqual(expected);
  expect(unringed, `${screen}: focus is visible on every control`).toEqual([]);
  await page.evaluate(() => { document.querySelectorAll<HTMLElement>("[data-f8]").forEach(node => { delete node.dataset.f8; delete node.dataset.f8Rest; }); document.querySelector("[data-f8-start]")?.remove(); });
}

const job = "01960000-0000-7000-8000-00000000f801";
const rates = [{ code: "FICTIONAL-A", description: "Fictional panel", unit: "panel", ratePence: 1000 }, { code: "FICTIONAL-B", description: "Fictional fitting", unit: "fitting", ratePence: 1234 }];
const base = { jobId: job, orderReference: "FICTIONAL-F8", note: "Practice only", hasPhoto: true, residentConfirmed: false, revisionHash: "a".repeat(64), steps: [], nextStepIndex: null, nextStepRole: null,
  clientRequired: false, linkIssued: false, linkClosed: null, outcome: null };
// One card for each office step the plan names: pricing, "is this really extra?", a held price to correct, approval, and a finished outcome.
const logged = { ...base, extraId: "f8-logged", description: "Unpriced fitting", state: "logged", quotedPence: null, netPence: null, requestId: null };
const deciding = { ...base, extraId: "f8-deciding", description: "Extra panel", state: "awaiting_approval", quotedPence: 1234, netPence: 1234, requestId: "f8-deciding-request",
  steps: [{ index: 0, role: "supervisor", done: false }], nextStepIndex: 0, nextStepRole: "supervisor", bindingId: "f8-binding", workOrderRevisionId: "f8-revision-2", entitlement: null, decisionNumber: 0,
  orderRevision: 2, orderLines: [{ code: "FICTIONAL-A", quantity: "1" }], claim: { sorCode: "FICTIONAL-A", claimedQuantity: "2" }, orderChangedSincePrice: false, needsReprice: false };
const held = { ...deciding, extraId: "f8-held", description: "Clear gutters", requestId: "f8-held-request", bindingId: "f8-held-binding", orderLines: [{ code: "FICTIONAL-B", quantity: "1" }],
  claim: { sorCode: "FICTIONAL-B", claimedQuantity: "2" }, orderChangedSincePrice: true, needsReprice: true };
const approved = { ...base, extraId: "f8-approved", description: "Replaced hinge", state: "approved", outcome: "approved", quotedPence: 1000, netPence: 1000, requestId: "f8-approved-request",
  steps: [{ index: 0, role: "supervisor", done: true }] };

async function office(page: Page, role: string, answers: Array<{ status: number; json: object }> = []) {
  const posts: string[] = [];
  let signedIn = true;
  await page.route("**/api/northside", route => route.fulfill({ json: {} }));
  await page.route("**/api/contractor/practice/acting-as", route => route.fulfill({ json: { state: "owner" } }));
  await page.route("**/api/northside/extras", route => signedIn
    ? route.fulfill({ json: { role, rates: { [job]: rates }, localLinks: [], extras: [logged, deciding, held, approved],
        queue: role === "supervisor" ? [{ job_id: job, variation_id: deciding.extraId, request_id: deciding.requestId, step_index: 0, overdue: true, escalated: false }] : [] } })
    : route.fulfill({ status: 401, json: { code: "UNAUTHENTICATED" } }));
  await page.route("**/api/northside/extras/*/revise", route => route.fulfill({ json: { rates } }));
  await page.route("**/api/northside/extras/*/*", route => {
    if (route.request().method() !== "POST") return route.fallback();
    posts.push(new URL(route.request().url()).pathname);
    const answer = answers.shift() ?? { status: 201, json: {} };
    return route.fulfill(answer);
  });
  await page.route(`**/api/contractor/jobs/${job}/duplicate-candidates`, route => route.fulfill({ json: { version: "extra-duplicate-candidates.v1", jobId: job, revision: 0,
    groups: [{ id: "f8-group", fingerprint: "b".repeat(64), extras: [{ extraId: "f8-dup-1", description: "Fictional duplicate one" }, { extraId: "f8-dup-2", description: "Fictional duplicate two" }] }], activeLinks: [] } }));
  return { posts, signOut: () => { signedIn = false; } };
}

test("F8 surveyor: pricing, entitlement decision and held-price correction meet WCAG 2.2 AA, with keyboard reach", async ({ page }) => {
  const o = await office(page, "surveyor", [{ status: 409, json: { code: "STALE_REVISION" } }]);
  await page.goto("/approvals/extras");
  await expect(page.getByTestId("extra-card")).toHaveCount(4);
  await expect(page.getByTestId("correct-price")).toBeVisible();
  await expect(page.locator(`#extra-${deciding.extraId}`).getByTestId("entitlement")).toBeVisible();
  await audit(page, "surveyor-list");
  await keyboard(page, "surveyor-list");

  // A filled correction, then the server's refusal: the error and recovery state is checked too.
  const card = page.locator(`#extra-${held.extraId}`);
  await card.locator(`#correct-qty-${held.extraId}`).fill("2");
  await card.locator(`#correct-reason-${held.extraId}`).selectOption({ index: 1 });
  await audit(page, "surveyor-correction-filled");
  await card.getByRole("button", { name: "Correct the price", exact: true }).click();
  await expect.poll(() => o.posts).toEqual([`/api/northside/extras/${held.extraId}/correct`]);
  await expect(page.locator("main").getByRole("alert").first()).toBeVisible();
  await audit(page, "surveyor-correction-refused");
  await keyboard(page, "surveyor-correction-refused");
});

test("F8 supervisor: overdue approval, rejection reason, withdrawal and duplicates meet WCAG 2.2 AA, with keyboard reach", async ({ page }) => {
  const o = await office(page, "supervisor", [{ status: 503, json: { code: "UNAVAILABLE" } }]);
  await page.goto("/approvals/extras");
  await expect(page.getByRole("region", { name: "Must decide", exact: true }).getByRole("link")).toHaveCount(1);
  const card = page.locator(`#extra-${deciding.extraId}`);
  await expect(card.getByRole("button", { name: "Approve as supervisor", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Possible duplicates", exact: true })).toBeVisible();
  await audit(page, "supervisor-list");
  await keyboard(page, "supervisor-list");

  await card.getByLabel("Reason for rejection").selectOption({ index: 1 });
  await card.getByRole("button", { name: "Reject this extra", exact: true }).click();
  await expect.poll(() => o.posts.length).toBe(1);
  await expect(page.locator("main").getByRole("alert").first()).toBeVisible();
  await audit(page, "supervisor-reject-uncertain");

  // Signed out on the next read: the sign-in message is the only state left.
  o.signOut();
  await page.reload();
  await expect(page.locator("main").getByRole("alert").first()).toContainText("Sign in to the practice first");
  await audit(page, "supervisor-signed-out");
  await keyboard(page, "supervisor-signed-out");
});

test("F8 client approval page meets WCAG 2.2 AA through view, refusal and decision, with keyboard reach", async ({ page }) => {
  let refuse = true;
  await page.route("**/api/northside", route => route.fulfill({ json: {} }));
  await page.route("**/api/contractor/practice/acting-as", route => route.fulfill({ json: { state: "owner" } }));
  await page.route("**/api/northside/client", route => {
    const body = route.request().postDataJSON() as { action: string };
    if (body.action === "view" && refuse) { refuse = false; return route.fulfill({ status: 403, json: { code: "EMAIL_MISMATCH" } }); }
    if (body.action === "view") return route.fulfill({ json: { view: { description: "Fictional extra panel", netPence: 1234, revisionHash: "c".repeat(64), expiresAt: "2026-12-31T00:00:00Z", requestRevision: 1,
      companyApprovals: [{ stepIndex: 0, role: "supervisor" }], doneWithoutRequiredPreapproval: false, workTiming: { startedAt: "2026-12-01T09:00:00Z", finishedAt: "2026-12-01T11:00:00Z" },
      approvalTimings: [{ stepIndex: 0, timing: "before_work" }] } } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`/extra-approval/${job}/f8-request#t=fictional-practice-link`);
  await audit(page, "client-start");
  await keyboard(page, "client-start");
  await page.getByLabel("The email address this link was sent to").fill("client@example.invalid");
  await page.getByRole("button", { name: "Show the extra", exact: true }).click();
  await expect(page.getByTestId("client-error")).toBeVisible();
  await audit(page, "client-refused");
  await page.getByRole("button", { name: "Show the extra", exact: true }).click();
  await expect(page.getByTestId("client-amount")).toHaveText("£12.34");
  await audit(page, "client-view");
  await keyboard(page, "client-view");
  await page.getByRole("button", { name: "Approve this extra", exact: true }).click();
  await expect(page.getByTestId("client-decided")).toBeVisible();
  await audit(page, "client-decided");
});

// H3-12.2 (Enterprise R1 acceptance, family 12): Sam's phone screens and the C4 sign-in pages under the same F8 rules
// as the office screens (WCAG 2.2 AA axe rules, Tab reach, a focus ring that differs from the resting style), at 360 and
// 1280 wide. Browser transport fixture only, as above. D6 keeps its own journey (#1235); the human evaluation is separate.
const sam = "01960000-0000-7000-8000-00000000f8a1", order = "01960000-0000-7000-8000-00000000f8a2", sor = "01960000-0000-7000-8000-00000000f8a3";
const samExtra = "01960000-0000-7000-8000-00000000f8a4", samRequest = "01960000-0000-7000-8000-00000000f8a5", scope = "01960000-0000-7000-8000-00000000f8a6";
const head = { environment: "synthetic_demo", realExternalActions: 0 };
async function phone(page: Page) {
  await page.route("**/api/northside", route => route.fulfill({ json: {} }));
  await page.route("**/api/contractor/practice/acting-as", route => route.fulfill({ json: { state: "operative" } }));
  await page.route("**/api/contractor/site/jobs", route => route.fulfill({ json: { version: "site-assigned-jobs.v1", ...head, truncated: false,
    jobs: [{ jobId: job, workOrderId: order, reference: "FICTIONAL-F8", priority: "routine", issuedOn: "2026-12-01", dueOn: null, openVisitId: null, lastCompletedVisit: null }] } }));
  await page.route("**/api/northside/extras", route => route.fulfill({ json: { role: "operative", settings: { fictional: true }, rates: {}, localLinks: [], queue: [],
    extras: [{ ...base, extraId: samExtra, description: "Extra panel", state: "awaiting_approval", quotedPence: 1234, netPence: 1234, requestId: samRequest }] } }));
  await page.route(`**/api/contractor/jobs/${job}/order-lines`, route => route.fulfill({ json: { version: "site-order-lines.v1", ...head, jobId: job, workOrderId: order, revision: 1,
    lines: [{ position: 0, scopeItemId: scope, clientLineReference: null, sorCode: "FICTIONAL-A", description: "Fictional panel", unit: "panel", quantity: "1" }] } }));
  await page.route(`**/api/contractor/jobs/${job}/sor-items/recent`, route => route.fulfill({ json: { version: "site-sor-recent-items.v1", ...head, jobId: job, sorVersionId: sor,
    items: [{ code: "FICTIONAL-B", description: "Fictional fitting", unit: "fitting" }] } }));
  await page.route(`**/api/contractor/jobs/${job}/site-extras/${samExtra}/proceed`, route => route.fulfill({ json: { version: "extra-proceed-view.v1", jobId: job, extraId: samExtra, requestId: samRequest, history: [] } }));
}

test("H3-12.2 Sam's phone: the log-an-extra screen meets WCAG 2.2 AA, with keyboard reach and visible focus", async ({ page }) => {
  await phone(page);
  await page.goto("/site/extra");
  await expect(page.locator("[data-site-extra-state='ready']")).toBeVisible();
  await expect(page.getByTestId("my-extra")).toHaveCount(1);
  // The closed rows are opened by keyboard, so the sweep reaches what is inside them too.
  for (const summary of await page.locator("main summary").all()) { await summary.focus(); await page.keyboard.press("Enter"); }
  await expect(page.locator("main details:not([open])")).toHaveCount(0);
  await audit(page, "phone-log-extra");
  await keyboard(page, "phone-log-extra");
  // Filled in, ready to attach the practice photo: the enabled form is checked too.
  await page.getByRole("button", { name: "Under way", exact: true }).click();
  await page.getByLabel("What extra did they ask for?").fill("Fictional extra panel");
  await page.getByLabel("Note for the office").fill("Fictional note");
  await expect(page.getByRole("button", { name: "Add a photo", exact: true })).toBeEnabled();
  await audit(page, "phone-log-extra-filled");
  await keyboard(page, "phone-log-extra-filled");
});

test("H3-12.2 C4 sign-in pages: the phone code page and the owner's operatives page meet WCAG 2.2 AA, with keyboard reach and visible focus", async ({ page }) => {
  const tenant = "01960000-0000-4000-8000-0000000f8c40", owner = "01960000-0000-4000-8000-0000000f8c41", csrf = "fictional-csrf-token-f8c4-0000000";
  let refuse = true;
  await page.route("**/api/auth/session", route => route.fulfill({ json: { version: "identity-session.v1", environment: "synthetic_demo",
    principal: { id: owner, sessionId: "01960000-0000-4000-8000-0000000f8c42" }, csrfToken: csrf, memberships: [{ id: owner, tenantId: tenant, role: "owner", name: "Fictional contractor" }] } }));
  await page.route("**/api/auth/operative-redeem", route => {
    if (refuse) { refuse = false; return route.fulfill({ status: 400, json: { code: "INVALID_CODE" } }); }
    return route.fulfill({ json: { version: "operative-redeemed.v1" } });
  });
  await page.route("**/api/auth/operatives", route => route.fulfill({ json: { version: "operative-roster.v1", codesBlocked: false,
    operatives: [{ membershipId: "01960000-0000-4000-8000-0000000f8c43", displayName: "Sam (fictional)", addedAt: "2026-12-06T09:00:00.000Z", openCodeExpiresAt: null, lastSignInAt: "2026-12-06T09:00:00.000Z" }] } }));

  await page.goto("/sign-in/operative");
  await audit(page, "c4-phone-code-start");
  await page.getByLabel("Your sign-in code").fill("ABCD-EFGH-JKMN-PQRS-TVWX");
  await keyboard(page, "c4-phone-code-start");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator("#operative-code-error")).toBeVisible();
  await audit(page, "c4-phone-code-refused");
  await keyboard(page, "c4-phone-code-refused");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("You're signed in on this phone.");
  await audit(page, "c4-phone-code-signed-in");
  await keyboard(page, "c4-phone-code-signed-in");

  await page.goto("/admin/contractor/operatives");
  await expect(page.getByRole("status").first()).toHaveText("Operatives loaded");
  await audit(page, "c4-owner-operatives");
  await keyboard(page, "c4-owner-operatives");
});

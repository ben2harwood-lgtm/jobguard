// EP-C5: every contractor route (Next.js, and the Nest operations in apps/api/openapi.json) names the real-PostgreSQL tests that prove it refuses (1) another company's ids and
// (2) ids outside the caller's own branch, team or contract scope. A new route, a renamed proof or a stale entry fails.
// The registry only points at proofs; the proofs themselves run in packages/db (pnpm test:db).
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

type Proof = { file: string; test: string };
/** A known, recorded hole: the route is NOT proven on this side. Each gap names its LATER file so it cannot go unseen. */
type Gap = { gap: string };
type Scope = Proof | Gap | { tenantWide: string };
type Entry = { company: Proof | Gap; scope: Scope };

const root = new URL("../../../../", import.meta.url);
const routesDir = new URL("apps/web/app/api/contractor/", root);
const dbTests = new URL("packages/db/test/", root);
const p = (file: string, test: string): Proof => ({ file: `${file}.test.ts`, test });
const wide = (why: string) => ({ tenantWide: why });
const LATER = "follow-ups/jobguard-1196-later-2026-12-04.md";
/** Kept for the next recorded hole: adding one is a review decision that also updates the gap list below. */
export const gap = (why: string): Gap => ({ gap: `${why} (LATER: ${LATER})` });

// Shared proofs, named once.
const sep = (test: string) => p("enterprise-separation.integration", test);
const audit = p("audit-export.integration", "exports one tenant only, including shared-user tenants");
const auditRoles = p("audit-export.integration", "allows only current tenant-wide owner/admin and durably audits every other role");
const connectorLists = p("connector-exceptions.integration", "shows each list only to its tenant-wide role, never another company's rows, and refuses a caller with neither role");
const customerLink = p("contractor-parties.integration", "C5 customer link: another company, every role without organisation.manage and an admin scoped away from the client's branch get the unknown-client answer and write nothing");
const commercialReads = p("extra-commercial-reads.integration", "refuses another company's session, another team's supervisor and another branch's surveyor");
const dashboard = p("enterprise-dashboard.integration", "[E9-12 E9-15] revocation takes effect on the next request and a session cannot choose a foreign context");
const dashboardScope = p("enterprise-dashboard.integration", "[E9-09 E9-10 E9-11 E9-13] applies covering dashboard grants and tenant scope before all output");
// The baseline routes call EnterpriseBaselineRepository.import/read: foreign read is NOT_FOUND and foreign team bindings are refused.
const baseline = p("enterprise-dashboard-stored.integration", "stores immutable history, serializes replay once, reproduces with a new repository instance and requires complete current team coverage");
const promptsRepo = p("enterprise-live-prompt-repository.integration", "rejects foreign, unknown and uncovered jobs, including another supervisor's job");
const promptsCommands = p("enterprise-live-prompt-commands.integration", "an unauthorised caller gets the identical EXTRA_FORBIDDEN for an unknown job, a foreign job");
const promptsOffice = p("enterprise-live-prompt-office.integration", "rechecks detail roles, tenant/job scope, and revoked grants even for empty jobs");
const duplicates = p("extra-duplicate-candidates.integration", "cross-tenant jobs, uncovered grants and wrong roles fail closed");
const dispositions = p("extra-duplicate-candidates.integration", "refuses reporters, pricers, forged actor, foreign tenant, uncovered and wrong roles");
const unlinks = p("extra-duplicate-candidates.integration", "ENT-3 relink refuses a forged actor, uncovered grant, wrong role and foreign tenant");
const sitePhotoCompany = p("site-practice-photo.integration", "[C4c-2] another company's job, an unknown job and an unassigned operative get NOT_FOUND with no evidence row");
const sitePhotoScope = p("site-practice-photo.integration", "[C4c-3] an operative moved off the job's team loses the photo with no evidence row");
const siteExtra = p("site-extra.integration", "[A10] tenant mismatch, foreign job, missing/unstamped contexts cannot touch tenant B");
const siteExtraSame = p("site-extra.integration", "[A3] an unauthorised caller gets the identical EXTRA_FORBIDDEN for an unknown job, a foreign job");
const pricingCompany = p("site-extra-pricing.integration", "[C11] another tenant: nothing crosses, nothing of tenant B is read, searched, priced or written");
const pricingScope = p("site-extra-pricing.integration", "[C9] every role that may not log gets EXTRA_FORBIDDEN, identical for an in-scope job, another branch's job");
const visitCompany = p("site-visit-authority.integration", "[B4] every job refusal is one decision: random id, another tenant's job");
const visitScope = p("site-visit-authority.integration", "[B1] the supervisor of another branch is refused as a job refusal");
const orderCheck = p("site-extra-order-check.integration", "[C11] another tenant's context, an unstamped context");
// One templated test per reader (sorItems and orderCheck), so the cited title keeps the template text.
const orderCheckScope = p("site-extra-order-check.integration", "[C10] ${name}: every job refusal is one NOT_FOUND");
const workOrdersCompany = p("work-order-import.integration", "answers another tenant's batch, order, job and revision ids exactly as it answers unknown ones");
const workOrdersScope = p("work-order-import.integration", "shows a branch-scoped admin only the orders, batches and revisions of clients in that branch");
const workOrderImportCompany = p("work-order-import.integration", "refuses another tenant's contract, client, site and team, committing nothing of those orders");
const workOrderImportScope = p("work-order-import.integration", "refuses a branch-A admin's revision and cancellation of a branch-B order through the import");
const assignments = p("job-scheduling.integration", "shows the assignment from the import to the people the job's scope covers, and refuses every other id with the same not-found");
const resident = p("job-scheduling.integration", "lets roles with resident.read read through the scope that covers the job's team, and no role without it");
const schedulingScope = p("work-order-import.integration", "scopes the revisions view and the scheduling projections to the same not-found for out-of-scope and non-existent ids");
const finish = p("contractor-job-finish.integration", "returns the same refusal for foreign, out-of-scope and absent jobs");
const supervisorQuery = p("site-supervisor-query.integration", "immutable query: replay, conflict, tenant/assignment/cancellation refusal");
const priceOrder = p("extra-price-permission-order.integration", "R183 binding, revoked membership, uncovered surveyor and foreign tenant refusals remain closed");
const proceed = p("extra-proceed.integration", "refuses wrong tenant/job/extra, unassigned or office actors, revoked members and unpriced/stale requests");
const actingAs = p("practice-worker-switch.integration", "[PW6] foreign target and context cannot select another company");
const actingAsTarget = p("practice-worker-switch.integration", "[PW5] a target linked to another company's sign-in locator is not eligible");
const statements = p("enterprise-fee-posting.integration", "ENT-11b self-attack: another company cannot read a statement, derivation or journals, or post its approval");
const promotions = p("connector-promotion.integration", "refuses a tenant-B principal in a tenant-A promotion transaction before importing or writing either tenant");
// GET lists staged imports: the list() proof, with a foreign session and unauthorised members.
const promotionsList = p("connector-promotion.integration", "does not restore materials visibility for supervisors, unauthorized/revoked members, foreign sessions or mismatched requests");
const promotionsScope = p("connector-promotion.integration", "hides foreign/altered event identities, refuses removed members and unauthorized members without writes");

// Scoped administrators and branch surveyors use the workspace: the conformance matrix runs own/other team, branch and region.
const workspaceScope = p("contractor.integration", "runs the command and query conformance matrix in own/other team, branch and region");
const workspace = p("contractor.integration", "isolates two contractor tenants and one small-builder tenant, including scoped IDs and pooled context");
const bundle = p("evidence-bundle-screen.integration", "checks actual approvals read-only, preserves absences, and refuses inaccessible/foreign jobs before reading objects");
const sorSearch = p("site-extra-order-check.integration", "[C11] another tenant's context, an unstamped context");
const sorSearchScope = orderCheckScope; // same templated [C10] test
const sorRecent = p("site-extra-recent-items.integration", "empty history is successful; search and recents have identical target refusals");
const practiceRevoke = p("contractor-practice-session.integration", "[PH11] all revoke refusals are indistinguishable and write nothing");
const financeOnly = "finance and tenant-wide roles only; there is no narrower scope to cross";
const rateSchedules = "rate schedules are company-level (no client, branch or team column): any member with contract.read lists them, and import is company administration";

const J = "/api/contractor/jobs/[id]";
const X = `${J}/site-extras/[extraId]`;
export const separationRegistry: Readonly<Record<string, Entry>> = {
  "GET /api/contractor": { company: workspace, scope: workspaceScope },
  "POST /api/contractor": { company: workspace, scope: workspaceScope },
  "GET /api/contractor/audit-exports": { company: audit, scope: auditRoles },
  "POST /api/contractor/audit-exports": { company: audit, scope: auditRoles },
  "POST /api/contractor/baseline": { company: baseline, scope: baseline },
  "POST /api/contractor/baseline/compare": { company: baseline, scope: baseline },
  "POST /api/contractor/clients/[clientId]/customer-link": { company: customerLink, scope: customerLink },
  "POST /api/contractor/dashboard": { company: dashboard, scope: dashboardScope },
  "GET /api/contractor/extra-work-list": { company: commercialReads, scope: commercialReads },
  "GET /api/contractor/extra-claim-search": { company: commercialReads, scope: commercialReads },
  [`GET ${J}/assignments`]: { company: assignments, scope: schedulingScope },
  [`GET ${J}/billing`]: { company: sep("C5-G6 billing read"), scope: wide(financeOnly) },
  // download reads through BillingRepository.read, so the read proof covers it.
  [`GET ${J}/billing/[action]`]: { company: sep("C5-G6 billing read"), scope: wide(financeOnly) },
  [`POST ${J}/billing/[action]`]: { company: sep("C5-G6 billing actions"), scope: wide(financeOnly) },
  [`GET ${J}/bundle-check`]: { company: bundle, scope: bundle },
  [`GET ${J}/duplicate-candidates`]: { company: duplicates, scope: duplicates },
  [`POST ${J}/duplicate-candidates`]: { company: duplicates, scope: duplicates },
  [`POST ${J}/duplicate-dispositions`]: { company: dispositions, scope: dispositions },
  [`POST ${J}/duplicate-unlinks`]: { company: unlinks, scope: unlinks },
  [`POST ${J}/finish`]: { company: finish, scope: finish },
  [`GET ${J}/office-signals`]: { company: promptsOffice, scope: promptsOffice },
  [`GET ${J}/order-check`]: { company: orderCheck, scope: orderCheckScope },
  [`GET ${J}/order-lines`]: { company: visitCompany, scope: visitScope },
  [`GET ${J}/possible-extras`]: { company: promptsRepo, scope: promptsRepo },
  [`GET ${J}/possible-extras/[promptId]`]: { company: promptsRepo, scope: promptsOffice },
  [`POST ${J}/possible-extras/[promptId]/confirm`]: { company: promptsCommands, scope: promptsRepo },
  [`POST ${J}/possible-extras/[promptId]/dismiss`]: { company: promptsCommands, scope: promptsRepo },
  [`POST ${J}/possible-extras/evaluate`]: { company: promptsCommands, scope: promptsRepo },
  [`GET ${J}/possible-extras/evidence`]: { company: promptsRepo, scope: promptsRepo },
  [`POST ${J}/possible-extras/materials`]: { company: promptsCommands, scope: promptsRepo },
  [`POST ${J}/possible-extras/observations`]: { company: promptsCommands, scope: promptsRepo },
  [`GET ${J}/resident-contact`]: { company: sep("C5-G5 resident contact"), scope: resident },
  [`POST ${J}/site-extras`]: { company: siteExtra, scope: siteExtraSame },
  [`POST ${J}/site-photo`]: { company: sitePhotoCompany, scope: sitePhotoScope },
  [`POST ${J}/site-extras/sor`]: { company: pricingCompany, scope: pricingScope },
  [`GET ${X}/asked-against-approved`]: { company: commercialReads, scope: commercialReads },
  [`GET ${X}/claim-record`]: { company: commercialReads, scope: commercialReads },
  [`POST ${X}/claim-export`]: { company: commercialReads, scope: commercialReads },
  [`GET ${X}/entitlement-context`]: { company: commercialReads, scope: commercialReads },
  [`POST ${X}/correct`]: { company: sep("C5-G4 held price correction"), scope: sep("C5-G4 held price correction") },
  [`POST ${X}/entitlement`]: { company: sep("C5-G3 entitlement decision"), scope: sep("C5-G3 entitlement decision") },
  [`GET ${X}/evidence`]: { company: sep("C5-G7 request evidence and pricing basis reads"), scope: sep("C5-G7 request evidence and pricing basis reads") },
  [`GET ${X}/price`]: { company: sep("C5-G7 request evidence and pricing basis reads"), scope: sep("C5-G7 request evidence and pricing basis reads") },
  [`POST ${X}/price`]: { company: priceOrder, scope: priceOrder },
  [`GET ${X}/proceed`]: { company: proceed, scope: proceed },
  [`POST ${X}/proceed`]: { company: proceed, scope: proceed },
  [`POST ${X}/reject`]: { company: sep("C5-G9 contractor rejection"), scope: sep("C5-G9 contractor rejection") },
  [`POST ${X}/revise`]: { company: priceOrder, scope: priceOrder },
  [`GET ${J}/site-visits`]: { company: workOrdersCompany, scope: schedulingScope },
  [`POST ${J}/site-visits/start`]: { company: visitCompany, scope: visitScope },
  [`POST ${J}/site-visits/[visitId]/complete`]: { company: visitCompany, scope: visitScope },
  [`GET ${J}/sor-items`]: { company: sorSearch, scope: sorSearchScope },
  [`GET ${J}/sor-items/recent`]: { company: sorRecent, scope: sorRecent },
  [`GET ${J}/supervisor-queries`]: { company: supervisorQuery, scope: supervisorQuery },
  [`POST ${J}/supervisor-queries`]: { company: supervisorQuery, scope: supervisorQuery },
  "GET /api/contractor/practice/acting-as": { company: actingAs, scope: actingAsTarget },
  "POST /api/contractor/practice/acting-as/end": { company: actingAs, scope: actingAsTarget },
  "POST /api/contractor/practice/workers/[workerId]/acting-as": { company: actingAs, scope: actingAsTarget },
  "POST /api/contractor/practice/session/revoke": { company: practiceRevoke, scope: wide("a practice session is one company's own sign-in; no narrower scope") },
  "GET /api/contractor/site/jobs": { company: visitCompany, scope: visitScope },
  "GET /api/contractor/site/extras": { company: p("site-my-extras.integration", "another company's member and a member with no extras see nothing of this company"), scope: p("site-my-extras.integration", "an operative moved off the job's team no longer lists its extras") },
  "GET /api/contractor/sor-versions": { company: sep("C5-G2 rate-list versions"), scope: wide(rateSchedules) },
  "POST /api/contractor/sor-versions": { company: sep("C5-G2 rate-list versions"), scope: wide(rateSchedules) },
  "GET /api/contractor/connector-exceptions": { company: connectorLists, scope: wide("owner/admin see connections, staged and refused attempts; finance sees billing, quarantine, deliveries and rejected reports: all tenant-wide roles") },
  "POST /api/contractor/connector-exceptions": { company: p("connector-exceptions.integration", "finance only, authority before the target, replay, conflict, already cleared, audit with the hash only"), scope: wide("acknowledging is tenant-wide finance only; the rejected-report ack is proven in connector-refusal-log (namespace, event id) keying") },
  "POST /api/contractor/statements/[action]": { company: p("enterprise-fee-statement-separation.integration", "another company cannot derive from this company's agreement, nor approve, dispute, post or simulate-invoice its statement"), scope: wide(financeOnly) },
  "GET /api/contractor/work-order-imports": { company: workOrdersCompany, scope: workOrdersScope },
  "POST /api/contractor/work-order-imports": { company: workOrderImportCompany, scope: workOrderImportScope },
  "GET /api/contractor/work-order-imports/[batchId]": { company: workOrdersCompany, scope: workOrdersScope },
  "GET /api/contractor/work-order-imports/connector-promotions": { company: promotionsList, scope: promotionsList },
  "POST /api/contractor/work-order-imports/connector-promotions": { company: promotions, scope: promotionsScope },
  "GET /api/contractor/work-orders/[workOrderId]/revisions": { company: workOrdersCompany, scope: workOrdersScope },
};

/** The Nest contractor operations in the checked-in OpenAPI inventory (apps/api/openapi.json), as `VERB /contractor/...`.
 * Each either names the web route that calls the same application method (so that route's proofs cover it) or has
 * its own entry. A new Nest operation, a stale entry or a `sameAs` that is not a registered web route fails (#1196 P2-6). */
type NestEntry = { sameAs: string } | Entry;
const NJ = "/contractor/jobs/{id}";
const same = (web: string): NestEntry => ({ sameAs: web });
export const nestSeparationRegistry: Readonly<Record<string, NestEntry>> = {
  "GET /contractor": same("GET /api/contractor"),
  // The web POST runs start (?action=start) and command through the same ContractorApplication methods.
  "POST /contractor/commands": same("POST /api/contractor"),
  "POST /contractor/practice": same("POST /api/contractor"),
  "GET /contractor/audit-exports": same("GET /api/contractor/audit-exports"),
  "POST /contractor/audit-exports": same("POST /api/contractor/audit-exports"),
  "POST /contractor/clients/{clientId}/customer-link": same("POST /api/contractor/clients/[clientId]/customer-link"),
  [`GET ${NJ}/assignments`]: same(`GET ${J}/assignments`),
  [`GET ${NJ}/billing`]: same(`GET ${J}/billing`),
  [`POST ${NJ}/billing/{action}`]: same(`POST ${J}/billing/[action]`),
  // The download reads through BillingRepository.read, like the web GET billing/[action].
  [`GET ${NJ}/billing/{batchId}/download`]: same(`GET ${J}/billing/[action]`),
  [`GET ${NJ}/order-check`]: same(`GET ${J}/order-check`),
  [`GET ${NJ}/order-lines`]: same(`GET ${J}/order-lines`),
  [`GET ${NJ}/possible-extras`]: same(`GET ${J}/possible-extras`),
  [`POST ${NJ}/possible-extras/evaluate`]: same(`POST ${J}/possible-extras/evaluate`),
  [`POST ${NJ}/possible-extras/materials`]: same(`POST ${J}/possible-extras/materials`),
  [`POST ${NJ}/possible-extras/observations`]: same(`POST ${J}/possible-extras/observations`),
  [`GET ${NJ}/possible-extras/{promptId}`]: same(`GET ${J}/possible-extras/[promptId]`),
  [`POST ${NJ}/possible-extras/{promptId}/confirm`]: same(`POST ${J}/possible-extras/[promptId]/confirm`),
  [`POST ${NJ}/possible-extras/{promptId}/dismiss`]: same(`POST ${J}/possible-extras/[promptId]/dismiss`),
  [`GET ${NJ}/resident-contact`]: same(`GET ${J}/resident-contact`),
  [`POST ${NJ}/site-extras`]: same(`POST ${J}/site-extras`),
  // Nest only: the phone's "did my note land?" lookup (SiteExtraRepository.resolveByCommand).
  [`GET ${NJ}/site-extras/by-command/{commandId}`]: {
    company: p("site-extra-resolve.integration", "every other case is the same NOT_FOUND and changes nothing"),
    scope: p("site-extra-resolve.integration", "losing cover after logging turns the answer into NOT_FOUND"),
  },
  [`POST ${NJ}/site-extras/sor`]: same(`POST ${J}/site-extras/sor`),
  [`GET ${NJ}/site-visits`]: same(`GET ${J}/site-visits`),
  [`POST ${NJ}/site-visits/start`]: same(`POST ${J}/site-visits/start`),
  [`POST ${NJ}/site-visits/{visitId}/complete`]: same(`POST ${J}/site-visits/[visitId]/complete`),
  [`GET ${NJ}/sor-items`]: same(`GET ${J}/sor-items`),
  [`GET ${NJ}/sor-items/recent`]: same(`GET ${J}/sor-items/recent`),
  [`GET ${NJ}/supervisor-queries`]: same(`GET ${J}/supervisor-queries`),
  [`POST ${NJ}/supervisor-queries`]: same(`POST ${J}/supervisor-queries`),
  "GET /contractor/practice/acting-as": same("GET /api/contractor/practice/acting-as"),
  "POST /contractor/practice/acting-as/end": same("POST /api/contractor/practice/acting-as/end"),
  "POST /contractor/practice/session/revoke": same("POST /api/contractor/practice/session/revoke"),
  "POST /contractor/practice/workers/{workerId}/acting-as": same("POST /api/contractor/practice/workers/[workerId]/acting-as"),
  "GET /contractor/site/jobs": same("GET /api/contractor/site/jobs"),
  "GET /contractor/sor-versions": same("GET /api/contractor/sor-versions"),
  "POST /contractor/sor-versions": same("POST /api/contractor/sor-versions"),
  "GET /contractor/work-order-imports": same("GET /api/contractor/work-order-imports"),
  "POST /contractor/work-order-imports": same("POST /api/contractor/work-order-imports"),
  "GET /contractor/work-order-imports/{batchId}": same("GET /api/contractor/work-order-imports/[batchId]"),
  "GET /contractor/work-orders/{workOrderId}/revisions": same("GET /api/contractor/work-orders/[workOrderId]/revisions"),
};
/** Every contractor operation in the checked-in OpenAPI inventory. */
export async function nestContractorKeys(): Promise<string[]> {
  const spec = JSON.parse(await readFile(new URL("apps/api/openapi.json", root), "utf8")) as { paths: Record<string, Record<string, unknown>> };
  return Object.entries(spec.paths).filter(([path]) => path === "/contractor" || path.startsWith("/contractor/"))
    .flatMap(([path, ops]) => Object.keys(ops).filter(verb => /^(get|post|put|patch|delete)$/u.test(verb)).map(verb => `${verb.toUpperCase()} ${path}`)).sort();
}

const VERB = /export\s+(?:async\s+function|const|function)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/gu;
async function routeFiles(dir: URL): Promise<URL[]> {
  const out: URL[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) out.push(...await routeFiles(new URL(`${entry.name}/`, dir)));
    else if (/^route\.(?:ts|tsx|js)$/u.test(entry.name)) out.push(new URL(entry.name, dir));
  }
  return out;
}
/** Every exported verb of every contractor route file, as `VERB /api/contractor/...`. Re-exports cannot be read, so they fail. */
export async function contractorRouteKeys(): Promise<string[]> {
  const keys: string[] = [];
  for (const file of await routeFiles(routesDir)) {
    const text = await readFile(file, "utf8"), path = fileURLToPath(file);
    if (/export\s*(?:\*|\{)/u.test(text)) throw new Error(`${path}: a re-export cannot be classified; export route handlers directly`);
    const route = "/api/contractor" + path.split("/app/api/contractor")[1]!.replace(/\/route\.(?:ts|tsx|js)$/u, "");
    for (const match of text.matchAll(VERB)) keys.push(`${match[1]} ${route}`);
  }
  return keys.sort();
}
const isProof = (scope: Scope | Gap): scope is Proof => "file" in scope;
const isGap = (scope: Scope | Gap): scope is Gap => "gap" in scope;
/** Titles of the tests that would run: it/test calls (and their .each/.only/.concurrent forms) parsed with the
 * TypeScript parser, so a commented-out test, an it.skip/it.todo, or anything inside describe.skip/todo never counts
 * as a proof (#1196 Codex P2-7). A template title counts as written, `${...}` included. */
// skipIf/runIf decide at run time, so a test behind either never counts as proof (#1527 Codex P2).
const SKIPPED = new Set(["skip", "todo", "fails", "skipIf", "runIf"]);
const chain = (node: ts.Expression): string[] => {
  if (ts.isIdentifier(node)) return [node.text];
  if (ts.isPropertyAccessExpression(node)) return [...chain(node.expression), node.name.text];
  if (ts.isCallExpression(node)) return chain(node.expression); // it.each([...])("title", ...)
  return [];
};
const titleOf = (node: ts.Expression | undefined, source: ts.SourceFile) =>
  node === undefined ? undefined : ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text
    : ts.isTemplateExpression(node) ? source.text.slice(node.getStart(source) + 1, node.end - 1) : undefined;
const activeTitles = (text: string): string[] => {
  const titles: string[] = [];
  const visit = (node: ts.Node, skipped: boolean): void => {
    let inner = skipped;
    if (ts.isCallExpression(node)) {
      const names = chain(node.expression);
      const skip = skipped || names.some(name => SKIPPED.has(name));
      if (names[0] === "describe") inner = skip;
      if ((names[0] === "it" || names[0] === "test") && !skip) {
        const title = titleOf(node.arguments[0], source);
        if (title !== undefined) titles.push(title);
      }
    }
    ts.forEachChild(node, child => visit(child, inner));
  };
  const source = ts.createSourceFile("proof.ts", text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  visit(source, false);
  return titles;
};
const parsed = new Map<string, string[]>();
const titled = (text: string, test: string) => {
  let titles = parsed.get(text);
  if (titles === undefined) { titles = activeTitles(text); parsed.set(text, titles); }
  return titles.some(title => title.startsWith(test));
};

describe("EP-C5 contractor route separation registry", () => {
  it("names a wrong-company and a wrong-scope proof for every Next.js contractor route, and nothing else", async () => {
    const keys = await contractorRouteKeys();
    expect(keys.length).toBeGreaterThan(50);
    expect(keys.filter(key => !Object.hasOwn(separationRegistry, key)), "routes with no separation proof").toEqual([]);
    expect(Object.keys(separationRegistry).filter(key => !keys.includes(key)), "stale registry entries").toEqual([]);
  });

  it("every cited proof is a real PostgreSQL test whose title starts with the cited text", async () => {
    const cache = new Map<string, string>();
    const missing: string[] = [];
    for (const [route, entry] of Object.entries(separationRegistry)) {
      for (const proof of [entry.company, entry.scope].filter(isProof)) {
        expect(proof.file, route).toMatch(/\.integration\.test\.ts$/u);
        let text = cache.get(proof.file);
        if (text === undefined) { text = await readFile(new URL(proof.file, dbTests), "utf8").catch(() => ""); cache.set(proof.file, text); }
        if (!titled(text, proof.test)) missing.push(`${route}: ${proof.file} "${proof.test}"`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("names a web route or its own proofs for every Nest contractor operation in the OpenAPI inventory, and nothing else", async () => {
    const keys = await nestContractorKeys();
    expect(keys.length).toBeGreaterThan(30);
    expect(keys.filter(key => !Object.hasOwn(nestSeparationRegistry, key)), "Nest operations with no separation proof").toEqual([]);
    expect(Object.keys(nestSeparationRegistry).filter(key => !keys.includes(key)), "stale Nest entries").toEqual([]);
    const webKeys = await contractorRouteKeys();
    const cache = new Map<string, string>(), problems: string[] = [];
    for (const [op, entry] of Object.entries(nestSeparationRegistry)) {
      if ("sameAs" in entry) { if (!webKeys.includes(entry.sameAs) || !Object.hasOwn(separationRegistry, entry.sameAs)) problems.push(`${op}: ${entry.sameAs} is not a registered web route`); continue; }
      for (const proof of [entry.company, entry.scope].filter(isProof)) {
        let text = cache.get(proof.file);
        if (text === undefined) { text = await readFile(new URL(proof.file, dbTests), "utf8").catch(() => ""); cache.set(proof.file, text); }
        if (!titled(text, proof.test)) problems.push(`${op}: ${proof.file} "${proof.test}"`);
      }
      if (isGap(entry.company) || isGap(entry.scope)) problems.push(`${op}: a Nest gap needs a review decision`);
    }
    expect(problems).toEqual([]);
  });

  it("a tenant-wide scope says why", () => {
    for (const [route, { scope }] of Object.entries(separationRegistry)) if ("tenantWide" in scope) expect(scope.tenantWide.length, route).toBeGreaterThan(20);
  });

  it("lists every known gap, each with its reason and LATER file; the list only shrinks", () => {
    const gaps = Object.entries(separationRegistry).flatMap(([route, e]) => [["company", e.company], ["scope", e.scope]].filter(([, s]) => isGap(s as Gap)).map(([side]) => `${side} ${route}`));
    for (const [route, e] of Object.entries(separationRegistry)) for (const side of [e.company, e.scope]) if (isGap(side)) expect(side.gap, route).toContain(LATER);
    // Adding a gap is a review decision: update this list in the same change, and remove a line when its proof lands.
    // All known gaps are closed (customer-link by contractor-parties C5, 6 Dec 2026). A new gap needs a review decision.
    expect(gaps.sort()).toEqual([]);
  });

  it("refuses an unlisted route, a stale entry and a proof title that is not a test", async () => {
    const titledTrue = titled('it("C5-G2 rate codes refuse", async () => {})', "C5-G2 rate codes");
    expect(titledTrue).toBe(true);
    expect(titled('// "C5-G2 rate codes" in a comment', "C5-G2 rate codes")).toBe(false);
    expect(titled('it.each([1, 2])("[PW6] foreign target %s", () => {})', "[PW6] foreign target")).toBe(true);
    // Only tests that would run count (#1196 Codex P2-7).
    expect(titled('// it("C5-G2 rate codes refuse", async () => {})', "C5-G2 rate codes")).toBe(false);
    expect(titled('/* it("C5-G2 rate codes refuse", () => {}) */', "C5-G2 rate codes")).toBe(false);
    expect(titled('it.skip("C5-G2 rate codes refuse", () => {})', "C5-G2 rate codes")).toBe(false);
    expect(titled('it.todo("C5-G2 rate codes refuse")', "C5-G2 rate codes")).toBe(false);
    expect(titled('describe.skip("g", () => { it("C5-G2 rate codes refuse", () => {}); })', "C5-G2 rate codes")).toBe(false);
    expect(titled('describe("g", () => { describe.todo("h", () => { it("C5-G2 rate codes refuse", () => {}); }); })', "C5-G2 rate codes")).toBe(false);
    expect(titled('const s = "it(\'C5-G2 rate codes refuse\', () => {})";', "C5-G2 rate codes")).toBe(false);
    expect(titled('describe("g", () => { it(`C5-G2 rate codes ${x}`, () => {}); })', "C5-G2 rate codes")).toBe(true);
    expect(titled('it(`[C10] ${name}: one NOT_FOUND`, () => {})', "[C10] ${name}: one")).toBe(true);
    expect(titled('describe.each([1])("g %s", () => { it.concurrent("C5-G2 rate codes refuse", () => {}); })', "C5-G2 rate codes")).toBe(true);
    expect(titled('it("other", () => {}); // it("C5-G2 rate codes refuse")', "C5-G2 rate codes")).toBe(false);
    expect(titled('it.skipIf(true)("C5-G2 rate codes refuse", () => {})', "C5-G2 rate codes")).toBe(false);
    expect(titled('it.runIf(false)("C5-G2 rate codes refuse", () => {})', "C5-G2 rate codes")).toBe(false);
    expect(titled('describe.skipIf(true)("g", () => { it("C5-G2 rate codes refuse", () => {}); })', "C5-G2 rate codes")).toBe(false);
    expect(titled('describe.runIf(false)("g", () => { it("C5-G2 rate codes refuse", () => {}); })', "C5-G2 rate codes")).toBe(false);
  });
});

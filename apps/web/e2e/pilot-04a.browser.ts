import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import { Pool } from "pg";
import { pilotApprovalFixture } from "../../../packages/config/src/policy-gates.pilot-test-fixture";
import { closeTestDatabase, freePort, installAuditCommandWriterRoles } from "../../../packages/db/test/pool-test-utils";

const hostname = "pilot-browser.invalid";
const fixtureDatabase = "jobguard_pilot_browser";
const tenant = randomUUID(), other = randomUUID(), sessionToken = randomBytes(32).toString("base64url");
let origin: string, directory: string, database: EmbeddedPostgres, admin: Pool;
let server: ChildProcess | undefined;
let storage: ReturnType<typeof createServer>;
let storedPhoto: { key: string; bytes: Buffer } | undefined;
let identityFixture: { member: string; digest: string; secret: string };

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "jobguard-pilot-browser-"));
  const dbPort = await freePort(57300, 100), port = await freePort(57500, 100);
  origin = `https://${hostname}:${port}`;
  const adminPassword = randomUUID(), runtimePassword = randomUUID(), identityPassword = randomUUID();
  const url = (user: string, password: string) => `postgresql://${user}:${password}@127.0.0.1:${dbPort}/${fixtureDatabase}`;
  database = new EmbeddedPostgres({ databaseDir: join(directory, "db"), port: dbPort, user: "postgres", password: adminPassword,
    persistent: true, createPostgresUser: process.getuid?.() === 0, initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => {} });
  await database.initialise();
  await database.start();
  await database.createDatabase(fixtureDatabase);
  admin = new Pool({ connectionString: url("postgres", adminPassword) });
  await admin.query(`CREATE ROLE jobguard_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; CREATE ROLE jobguard_session_lookup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; CREATE ROLE jobguard_money_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  await installAuditCommandWriterRoles(admin);
  const nativeImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<typeof import("@jobguard/db")>;
  const { migrate } = await nativeImport(pathToFileURL(join(process.cwd(), "../../packages/db/dist/index.js")).href);
  await migrate(admin);
  await admin.query(`ALTER ROLE jobguard_runtime LOGIN PASSWORD '${runtimePassword}'; ALTER ROLE jobguard_identity LOGIN PASSWORD '${identityPassword}'`);

  storage = createServer((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    if (!request.headers.authorization) {
      response.writeHead(403).end();
    } else if (url.searchParams.has("versioning")) {
      response.writeHead(200, { "content-type": "application/xml" })
        .end("<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>");
    } else if (storedPhoto && url.pathname === `/jobguard-pilot-browser/${storedPhoto.key}` &&
      url.searchParams.get("versionId") === "fictional-v1") {
      response.writeHead(200, { "x-amz-version-id": "fictional-v1", "content-type": "image/png",
        "content-length": storedPhoto.bytes.length }).end(request.method === "HEAD" ? undefined : storedPhoto.bytes);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => storage.listen(0, "127.0.0.1", resolve));
  const address = storage.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture storage port");
  const bindings = {
    PILOT_RUNTIME_DATABASE_URL: url("jobguard_runtime", runtimePassword),
    IDENTITY_DATABASE_URL: url("jobguard_identity", identityPassword),
    AUTH_CODE_SECRET: randomBytes(32).toString("hex"),
    AUTH_ALLOWED_ORIGIN: origin,
    PILOT_API_ORIGIN: "https://pilot-api-browser.invalid",
    S3_ENDPOINT: `http://127.0.0.1:${address.port}`,
    S3_REGION: "fictional",
    S3_BUCKET: "jobguard-pilot-browser",
    S3_ACCESS_KEY_ID: "fictional-browser-key",
    S3_SECRET_ACCESS_KEY: randomBytes(32).toString("hex"),
  };
  const approval = pilotApprovalFixture();
  Object.assign(process.env, approval.env, bindings, {
    JOBGUARD_PILOT_21_APPROVAL: JSON.stringify({ ...approval.approval, expiresAt: new Date(Date.now() + 600_000).toISOString() }),
    JOBGUARD_PILOT_RESOURCES: JSON.stringify({ version: "pilot-resources.v1", sha256: Object.fromEntries(
      Object.entries(bindings).map(([key, value]) => [key, createHash("sha256").update(value).digest("hex")]),
    ) }),
  });
  const user = randomUUID(), account = randomUUID(), member = randomUUID();
  await admin.query("INSERT INTO identity.identity_user(id) VALUES($1)", [user]);
  await admin.query("INSERT INTO identity.user_email(email,user_id) VALUES('builder@browser-fixture.invalid',$1)", [user]);
  await admin.query("INSERT INTO control_plane.tenant(id) VALUES($1),($2)", [tenant, other]);
  await admin.query("INSERT INTO app.account(id,tenant_id,name) VALUES($1,$2,'Fictional Browser Builder')", [account, tenant]);
  await admin.query("INSERT INTO app.membership(id,tenant_id,account_id,identity_user_id,role) VALUES($1,$2,$3,$4,'owner')", [member, tenant, account, user]);
  await admin.query("INSERT INTO identity.membership_locator(user_id,tenant_id,membership_id) VALUES($1,$2,$3)", [user, tenant, member]);
  const digest = createHmac("sha256", bindings.AUTH_CODE_SECRET).update(`session:${sessionToken}`).digest("hex");
  identityFixture = { member, digest, secret: bindings.AUTH_CODE_SECRET };
  await admin.query("INSERT INTO identity.session(id,user_id,environment,token_digest,csrf_token,expires_at) VALUES($1,$2,'pilot_no_charge',$3,$4,now()+interval '1 hour')",
    [randomUUID(), user, digest, randomBytes(32).toString("base64url")]);
  for (const [owner, title] of [[tenant, "Visible pilot fixture"], [other, "Other tenant fixture"]]) {
    const id = randomUUID();
    await admin.query("INSERT INTO app.job(tenant_id,id,title) VALUES($1,$2,$3)", [owner, id, title]);
    await admin.query("INSERT INTO app.job_commercial_track(tenant_id,job_id,job_track,environment,provenance) VALUES($1,$2,'small_builder','pilot_no_charge','quote_activation')", [owner, id]);
  }
  const key = join(directory, "key.pem"), cert = join(directory, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${hostname}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
  server = fork(join(__dirname, "pilot-04a-server.mjs"), [hostname, String(port), key, cert], { execArgv: [] });
  await Promise.race([
    once(server, "message"),
    once(server, "exit").then(([code]) => { throw new Error(`Pilot fixture server exited with status ${code}`); }),
  ]);
});

test.afterAll(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
  if (storage) await new Promise<void>(resolve => storage.close(() => resolve()));
  if (database && admin) await closeTestDatabase(database, join(directory, "db"), admin);
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function stagePilotQuote(page: Page, width: number) {
  const sessionResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/session");
  await page.goto(`${origin}/jobs`);
  const sessionView = await sessionResponse;
  expect(sessionView.ok(), sessionView.ok() ? "" : await sessionView.text()).toBe(true);
  await expect(page.getByText("Visible pilot fixture")).toBeVisible();
  await expect(page.getByText("Other tenant fixture")).toHaveCount(0);
  await page.getByRole("link", { name: "New job" }).click();
  const title = `Fictional shed ${width}`;
  const notes = `JOB: ${title}\nITEM: Paint shed | QTY: 1 | UNIT: item | RATE: £100.00`;
  if (width === 360) {
    await page.addInitScript(text => {
      window.__JOBGUARD_SPEECH_ADAPTER__ = {
        configuration: { language: "en-GB", processLocally: true, remoteFallback: false },
        available: async () => "installed",
        install: async () => true,
        start(callbacks) {
          queueMicrotask(() => { callbacks.final(text, "fixture-final"); callbacks.end(); });
          return { stop() {}, cancel() {} };
        },
      };
    }, notes);
    await page.reload();
    await page.getByRole("button", { name: "Talk through the example", exact: true }).click();
    await page.getByRole("button", { name: "Use these words" }).click();
  } else {
    await page.getByLabel("Work details").fill(notes);
  }
  await page.getByRole("button", { name: "Make my draft" }).click();
  await page.getByRole("button", { name: "Check and edit my draft" }).click();
  await page.getByRole("button", { name: "Save customer and site" }).click();
  await expect(page.getByTestId("job-party-details")).toBeVisible();
  await expect(page.getByTestId("party-customer")).toHaveText("Practice Customer");
  await expect(page.getByText(width === 360 ? "On-device dictation · checked by you" : "Typed notes · checked by you")).toBeVisible();
  await page.getByRole("button", { name: "Accept Paint shed", exact: true }).click();
  await page.getByLabel("Answer Confirm disposal and waste allowance").fill("Included in the fictional scope");
  await page.getByRole("button", { name: /confirm scope/i }).click();
  await page.getByRole("button", { name: "Price the work" }).click();
  await page.getByText("Business details for the quote").click();
  await page.getByLabel("Trading name").fill("Fictional Browser Builder");
  await page.getByLabel(/Business address/).fill("1 Fixture Lane");
  await page.getByLabel("Business email").fill("builder@browser-fixture.invalid");
  await page.getByRole("button", { name: "Save business details" }).click();
  await expect(page.getByText("Business details saved.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Save draft revision" }).click();
  await expect(page.getByTestId("quote-revision")).toHaveText("1");
  await page.getByRole("button", { name: "Preview this quote" }).click();
  const hash = page.getByTestId("quote-artifact-hash");
  await expect(hash).toHaveText(/^[a-f0-9]{64}$/);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download quote PDF" }).click();
  const path = await (await download).path();
  expect(createHash("sha256").update(await readFile(path!)).digest("hex")).toBe(await hash.textContent());
  await page.getByRole("button", { name: "Approve and stage this quote and invitation" }).click();
  await expect(page.getByText("Quote and customer invitation queued. Nothing sent yet.")).toBeVisible();
}

for (const viewport of [{ width: 360, height: 800 }, { width: 1280, height: 800 }]) {
  test(`verified builder can capture and stage an exact quote at ${viewport.width}px`, async ({ page, context }) => {
    await page.setViewportSize(viewport);
    await context.addCookies([{ name: "__Host-jobguard_pilot_session", value: sessionToken, url: origin, httpOnly: true, secure: true, sameSite: "Lax" }]);
    await stagePilotQuote(page, viewport.width);
    const title = `Fictional shed ${viewport.width}`;
    await page.getByRole("button", { name: "Record fixture acceptance" }).click();
    await expect(page.getByText(/Acceptance recorded from a customer fixture/)).toBeVisible();
    const savedJob = page.url();
    await page.getByRole("button", { name: "Switch this job live" }).click();
    await expect(page.getByText("Job live on the accepted quote. No Complete Works charge.")).toBeVisible();
    expect(page.url()).toBe(savedJob);
    await page.getByRole("button", { name: "Start work", exact: true }).click();
    await expect(page.getByText("In progress", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Mark complete" })).toBeDisabled();
    const extras = page.locator("section.card").filter({ has: page.getByRole("heading", { name: "Extras", exact: true }) });
    await extras.getByRole("textbox", { name: "Extra work", exact: true }).fill("Paint the fictional shelf");
    await extras.getByRole("button", { name: "Log this extra", exact: true }).click();
    await expect(extras.getByText("Paint the fictional shelf · draft", { exact: true })).toBeVisible();
    await page.reload();
    await expect(extras.getByText("Paint the fictional shelf · draft", { exact: true })).toBeVisible();
    await page.goto(`${origin}/jobs`);
    await expect(page.getByText(title)).toBeVisible();
  });
}

test("pilot customer reviews an exact quote and acts on their live job at 360px", async ({ page, context, browser }) => {
  await context.addCookies([{ name: "__Host-jobguard_pilot_session", value: sessionToken, url: origin, httpOnly: true, secure: true, sameSite: "Lax" }]);
  await page.setViewportSize({ width: 360, height: 800 });
  await stagePilotQuote(page, 360);

  const jobId = new URL(page.url()).pathname.split("/")[2]!;
  const { customer_id: customerId } = (await admin.query(
    `SELECT b.customer_id FROM app.job_party_current p JOIN app.job_party_binding b
      ON (p.tenant_id,p.job_id,p.binding_id)=(b.tenant_id,b.job_id,b.id) WHERE p.tenant_id=$1 AND p.job_id=$2`,
    [tenant, jobId],
  )).rows[0];
  const session = await page.evaluate(async () => {
    const response = await fetch("/api/auth/session", { cache: "no-store" });
    return { status: response.status, body: await response.json() as { csrfToken: string } };
  });
  expect(session.status).toBe(200);
  const { csrfToken } = session.body;
  const issued = await post<{ grantId: string }>(page, "/api/customer-portal/issue",
    { version: "customer-link-issue.v1", tenantId: tenant, jobId, customerId }, { "x-csrf-token": csrfToken });
  expect(issued.status, JSON.stringify(issued.body)).toBe(200);
  const { grantId } = issued.body;
  const { adapter, recipient, immutable_content: reference } = (await admin.query(`
    SELECT o.adapter,o.recipient,o.immutable_content FROM app.customer_portal_grant g
    JOIN app.action_outbox o ON (g.tenant_id,g.outbox_id)=(o.tenant_id,o.id)
    WHERE g.tenant_id=$1 AND g.id=$2`, [tenant, grantId])).rows[0];
  expect(adapter).toBe("fake_email");
  expect(recipient).toMatch(/@[^@]+\.invalid$/u);
  const loadDb = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<typeof import("@jobguard/db")>;
  const db = await loadDb(pathToFileURL(join(process.cwd(), "../../packages/db/dist/index.js")).href);
  // An isolated mailbox consumes the persisted invitation reference for just its intended recipient.
  const hmac = (value: string) => createHmac("sha256", identityFixture.secret).update(value).digest("hex");
  const inbox = new Map([[recipient, db.customerSigninLink(reference, hmac)]]);
  expect(inbox.get("uninvited@fixture.invalid")).toBeUndefined();

  const customer = await browser.newContext({ viewport: { width: 360, height: 800 }, ignoreHTTPSErrors: true });
  try {
    const portal = await customer.newPage();
    await portal.goto(`${origin}${inbox.get(recipient)}`);
    await portal.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(portal.getByText("You are signed in to this job.")).toBeVisible();
    expect(portal.url()).not.toContain("#");
    const view = await customer.newPage();
    const quote = await portal.getByRole("link", { name: "Review your quote" }).getAttribute("href");
    await view.goto(`${origin}${quote}`);
    await expect(view.getByRole("heading", { name: "Domestic cancellation-notice kit" })).toBeVisible();
    await view.getByRole("button", { name: "Accept this quote" }).click();
    await expect(view.getByText("You accepted this quote.")).toBeVisible();

    await page.reload();
    await expect(page.getByText(/Accepted by the authenticated customer/)).toBeVisible();
    await page.getByRole("button", { name: "Switch this job live" }).click();
    await expect(page.getByText("Job live on the accepted quote. No Complete Works charge.")).toBeVisible();

    const { member, digest } = identityFixture;
    const actor = (await admin.query("SELECT identity_user_id FROM app.membership WHERE tenant_id=$1 AND id=$2", [tenant, member])).rows[0];
    const builderContext = db.verifiedTenantContextFromMembership(
      { tenantId: tenant, identityUserId: actor.identity_user_id, membershipId: member } as Parameters<typeof db.verifiedTenantContextFromMembership>[0],
      { kind: "real", credential: digest },
    );
    const extra = randomUUID();
    const description = "Paint the fictional shelf";
    await new db.VariationRepository(admin).logBuilderExtra(builderContext, {
      version: "log-builder-extra.v1", actorMembershipId: member, deviceId: null, deviceCapturedAt: null,
      proposal: { version: "variation-proposal.v1", id: extra, jobId, scopeItemId: extra, existingScopeItemId: null,
        lineageParentScopeItemId: null, captureKind: "text", captureText: description, description, suggestion: null },
      price: { quantity: "1", unit: "item", unitRatePence: 5000, direction: "addition", confirmedByMembershipId: member,
        rateProvenance: { kind: "human_entered", sourceRef: "synthetic://fixture", sourceHash: "a".repeat(64), rateVersion: "fixture-v1" } },
    }, true);
    await view.goto(`${origin}/customer/extras?jobId=${jobId}`);
    await view.getByRole("button", { name: "Approve revision 1 for £50.00 net" }).click();
    await expect(view.getByText("Approved · authenticated customer")).toBeVisible();

    await seedStage(db, builderContext, jobId);
    await view.goto(`${origin}/customer/jobs/${jobId}`);
    await view.getByRole("button", { name: "Acknowledge this recorded completion" }).click();
    await expect(view.getByText("Historical acknowledgement recorded.")).toBeVisible();

    const read = (requestedJob: string) => post(view, "/api/customer-portal/read",
      { version: "customer-read.v1", jobId: requestedJob });
    const own = await read(jobId);
    expect(own.status).toBe(200);
    const cookie = (await customer.cookies()).find(item => item.name === "__Host-jobguard_pilot_customer");
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict", expires: -1 });
    await checkDirectNestRead(jobId, `${cookie!.name}=${cookie!.value}`, own.body);
    const foreign = await read(randomUUID());
    expect(foreign.status).toBe(401);
    expect(foreign.body).toEqual({ code: "CUSTOMER_REFUSED" });

    await portal.getByLabel("Message", { exact: true }).fill("There are exposed live wires beside the new socket.");
    await portal.getByRole("button", { name: "Save message" }).click();
    await expect(portal.getByText("Message saved for your builder with its evidence.")).toBeVisible();
    await view.goto(`${origin}${inbox.get(recipient)}`);
    await view.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(view.getByText(/This link is unavailable/)).toBeVisible();
    await portal.getByRole("button", { name: "Sign out" }).click();
    await expect(portal.getByText("You are signed out.")).toBeVisible();
    expect((await read(jobId)).status).toBe(401);
  } finally {
    await customer.close();
  }
});

async function post<T = unknown>(page: Page, path: string, body: unknown, headers: Record<string, string> = {}) {
  return page.evaluate(async ({ path, body, headers }) => {
    const response = await fetch(path, {
      method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as T };
  }, { path, body, headers });
}

async function seedStage(db: typeof import("@jobguard/db"), builder: import("@jobguard/db").VerifiedTenantContext, jobId: string) {
  await db.withTenant(admin, builder, async ({ $client }) => {
    const { scope_item_id: scope } = (await $client.query("SELECT scope_item_id FROM app.scope_revision WHERE tenant_id=$1 AND job_id=$2 ORDER BY revision LIMIT 1", [tenant, jobId])).rows[0];
    const evidence = randomUUID(), link = randomUUID(), version = randomUUID(), hash = "a".repeat(64);
    await $client.query(`INSERT INTO app.evidence_upload(tenant_id,id,job_id,scope_item_id,object_key,expected_sha256,expected_content_type,
      maximum_bytes,retention_class,expires_at,state,object_version_id,server_received_at,server_verified_at)
      VALUES($1,$2::uuid,$3,$4,$2::text,$5,'image/png',100,'standard_evidence',clock_timestamp()+interval '1 day','verified',$6,clock_timestamp(),clock_timestamp())`,
      [tenant, evidence, jobId, scope, hash, version]);
    await $client.query(`INSERT INTO app.evidence_object(tenant_id,id,upload_id,job_id,scope_item_id,kind,evidence_type,object_key,object_version_id,
      sha256,byte_length,content_type,retention_class,server_received_at,server_verified_at)
      VALUES($1,$2::uuid,$2::uuid,$3,$4,'original','completion_photo',$2::text,$5,$6,80,'image/png','standard_evidence',clock_timestamp(),clock_timestamp())`,
      [tenant, evidence, jobId, scope, version, hash]);
    await $client.query("INSERT INTO app.evidence_link(tenant_id,id,evidence_id,job_id,scope_item_id,required_evidence_type) VALUES($1,$2,$3,$4,$5,'completion_photo')",
      [tenant, link, evidence, jobId, scope]);
    await $client.query("INSERT INTO app.stage_completion(tenant_id,id,job_id,scope_item_id,stage,evidence_link_id,command_id) VALUES($1,$2,$3,$4,'completion-photo-stage',$5,$6)",
      [tenant, randomUUID(), jobId, scope, link, randomUUID()]);
  });
}

async function checkDirectNestRead(jobId: string, cookie: string, expected: unknown) {
  const port = await freePort(57600, 100);
  const api = fork(join(process.cwd(), "../api/dist/main.js"), [], {
    env: { ...process.env, API_PORT: String(port) }, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const send = (path: string, body?: unknown) => new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = httpRequest({
      hostname: "127.0.0.1", port, path, method: body === undefined ? "GET" : "POST",
      headers: { host: "pilot-api-browser.invalid", origin, cookie: body === undefined ? "" : cookie, "content-type": "application/json" },
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.setTimeout(3000, () => req.destroy(new Error("Pilot fixture API timed out")));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  try {
    await expect.poll(async () => (await send("/healthz").catch(() => undefined))?.status, { timeout: 10_000 }).toBe(200);
    expect(await send("/customer-portal/read", { version: "customer-read.v1", jobId })).toEqual({ status: 200, body: expected });
    expect(await send("/customer-portal/read", { version: "customer-read.v1", jobId: randomUUID() })).toEqual({ status: 401, body: { code: "CUSTOMER_REFUSED" } });
  } finally {
    if (api.exitCode === null && api.signalCode === null) {
      const exited = once(api, "exit");
      api.kill();
      await exited;
    }
  }
}

test("pilot owner locks, waits for a certificate, disputes and confirms a draft while invoices are pending", async ({ page, context }) => {
  await page.setViewportSize({ width: 1080, height: 900 });
  await context.addCookies([{ name: "__Host-jobguard_pilot_session", value: sessionToken, url: origin,
    httpOnly: true, secure: true, sameSite: "Lax" }]);
  await stagePilotQuote(page, 1080);
  await page.getByRole("button", { name: "Record fixture acceptance" }).click();
  await expect(page.getByText(/Acceptance recorded from a customer fixture/)).toBeVisible();
  await page.getByRole("button", { name: "Switch this job live" }).click();
  await expect(page.getByText("Job live on the accepted quote. No Complete Works charge.")).toBeVisible();
  const jobId = new URL(page.url()).pathname.split("/")[2]!;
  await page.getByRole("button", { name: "Start work", exact: true }).click();
  await expect(page.getByText("In progress", { exact: true })).toBeVisible();
  const finalCheck = `/api/jobs/${jobId}/final-check`;
  const { csrfToken } = await page.evaluate(async () =>
    (await fetch("/api/auth/session")).json() as Promise<{ csrfToken: string }>);
  const headers = { "x-csrf-token": csrfToken, "x-tenant-id": tenant };
  const readCheck = () => page.evaluate(async ({ finalCheck, headers }) => {
    const response = await fetch(finalCheck, { headers, cache: "no-store" });
    return { status: response.status, body: await response.json() };
  }, { finalCheck, headers });

  await expect(page.getByText("Final Check terms are not yet approved.")).toBeVisible();
  await expect(page.getByTestId("final-check-reveal")).toHaveCount(0);
  const unlocked = await readCheck();
  expect(unlocked).toEqual({ status: 200, body: { state: "unlocked", items: [], message: null } });

  const nativeImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  const dbModule = await nativeImport(pathToFileURL(join(process.cwd(), "../../packages/db/dist/index.js")).href) as typeof import("@jobguard/db");
  const workerModule = await nativeImport(pathToFileURL(join(process.cwd(), "../api/dist/pilot-worker.js")).href) as typeof import("../../api/src/pilot-worker.js");
  const { generatePracticePng } = await nativeImport(pathToFileURL(join(process.cwd(), "../../packages/db/dist/practice-proof-image.js")).href) as
    typeof import("../../../packages/db/src/practice-proof-image.js");
  const { pilotFixtureFinalCheckPorts } = await nativeImport(pathToFileURL(join(process.cwd(), "../../packages/db/dist/shadow-detection-repository.js")).href) as
    typeof import("../../../packages/db/src/shadow-detection-repository.js");
  const photo = generatePracticePng();
  const photoHash = createHash("sha256").update(photo).digest("hex");
  const scope = (await admin.query("SELECT id FROM app.scope_identity WHERE tenant_id=$1 AND job_id=$2 AND state='confirmed'",
    [tenant, jobId])).rows[0].id as string;
  const proofPath = `/api/jobs/${jobId}/proof`;
  const upload = await post<{ uploadId: string; uploadUrl: string }>(page, proofPath, {
    version: "pilot-proof.v1", action: "begin", commandId: randomUUID(), scopeItemId: scope,
    expectedSha256: photoHash, byteLength: photo.length, contentType: "image/png",
  }, headers);
  expect(upload.status, JSON.stringify(upload.body)).toBe(200);
  const key = new URL(upload.body.uploadUrl).pathname.replace(/^\/jobguard-pilot-browser\//u, "");
  storedPhoto = { key, bytes: photo };
  const proof = await post<{ evidenceId: string }>(page, proofPath, {
    version: "pilot-proof.v1", action: "finalize", commandId: randomUUID(), uploadId: upload.body.uploadId,
    objectVersionId: "fictional-v1",
  }, headers);
  expect(proof.status, JSON.stringify(proof.body)).toBe(200);
  const evidence = proof.body.evidenceId;
  const receipt = (await admin.query("SELECT server_received_at::text AS received FROM app.evidence_object WHERE tenant_id=$1 AND id=$2",
    [tenant, evidence])).rows[0];
  const descriptions = ["Fitted shelving units", "Installed kitchen tiles"] as const;
  for (const description of descriptions) {
    const signal = randomUUID();
    await admin.query(`INSERT INTO app.shadow_commercial_signal(
      tenant_id,job_id,id,work_id,signal_type,detector_kind,detector_version,evidence_cutoff_at,description,confidence_band,state)
      VALUES($1,$2,$3,$4,'possible_extra','deterministic','synthetic.v1',clock_timestamp(),$5,'low','held_for_final_check')`,
    [tenant, jobId, signal, randomUUID(), description]);
    await admin.query(`INSERT INTO app.shadow_signal_evidence(tenant_id,job_id,signal_id,evidence_id,object_version_id,sha256,source_received_at)
      VALUES($1,$2,$3,$4,'fictional-v1',$5,$6)`, [tenant, jobId, signal, evidence, photoHash, receipt.received]);
    await expect(page.getByText(description, { exact: true })).toHaveCount(0);
  }
  expect(await readCheck()).toEqual(unlocked);
  await expect(page.getByTestId("final-check-reveal")).toHaveCount(0);

  const terms = "pilot_final_check_terms.v1";
  await admin.query("INSERT INTO app.pilot_final_check_terms_approval(tenant_id,version,approval_sha256) VALUES($1,$2,$3)",
    [tenant, terms, createHash("sha256").update(terms).digest("hex")]);
  await page.reload();
  await page.getByRole("button", { name: "Mark complete" }).click();
  await expect(page.getByText("Complete", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Prepare final account" }).click();
  await page.getByRole("combobox", { name: /Paint shed/ }).selectOption("done");
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Complete final account" }).click();
  await expect(page.getByText("Final account locked.", { exact: true })).toBeVisible();
  await expect(page.getByTestId("final-check-status")).toContainText("Running Complete Works' final check");

  const runtimeUrl = new URL(process.env.PILOT_RUNTIME_DATABASE_URL!);
  const shadowPassword = randomUUID();
  await admin.query(`CREATE ROLE jobguard_pilot_shadow_login LOGIN PASSWORD '${shadowPassword}';
    GRANT jobguard_shadow,jobguard_pilot_final_check TO jobguard_pilot_shadow_login`);
  runtimeUrl.username = "jobguard_pilot_shadow_login";
  runtimeUrl.password = shadowPassword;
  const shadow = new Pool({ connectionString: runtimeUrl.toString() });
  try {
    const { rows } = await shadow.query("SELECT * FROM app.pilot_final_check_requests()");
    const reservation = rows.find(row => row.job_id === jobId);
    expect(reservation).toBeDefined();
    const task = { version: "final-check-task.v1" as const, jobId, tenantId: tenant,
      lockId: reservation.lock_id, manifestId: reservation.manifest_id, executionId: randomUUID() };
    await shadow.query("SELECT app.pilot_final_check_ack($1,$2,$3,$4)", [tenant, jobId, task.lockId, task.manifestId]);
    const { requirePilotG1 } = await nativeImport(pathToFileURL(join(process.cwd(), "../../packages/config/dist/index.js")).href) as typeof import("../../../packages/config/src/index.js");
    const executor = workerModule.pilotFinalCheckExecutor(shadow, () => requirePilotG1(process.env), pool => {
      const certificates = new dbModule.FinalCheckCompletionRepository(pool);
      return { worker: pilotFixtureFinalCheckPorts(pool, photoHash), publish: certificates.publish.bind(certificates) };
    });
    const actor = (await admin.query("SELECT identity_user_id FROM app.membership WHERE tenant_id=$1 AND id=$2",
      [tenant, identityFixture.member])).rows[0];
    // The fixture leaves request credentials off the worker context. The dedicated
    // shadow login still has to bind the exact persisted reservation in PostgreSQL.
    const workerContext = dbModule.verifiedTenantContextFromMembership({
      tenantId: tenant, membershipId: identityFixture.member, identityUserId: actor.identity_user_id,
    } as Parameters<typeof dbModule.verifiedTenantContextFromMembership>[0]);
    await workerModule.pilotWorkerTasks(payload => executor(workerContext, payload)).final_check!(task, {} as never);
    expect((await admin.query("SELECT check_id FROM app.shadow_final_check_completion WHERE tenant_id=$1 AND job_id=$2",
      [tenant, jobId])).rows).toEqual([{ check_id: task.manifestId }]);
  } finally { await shadow.end(); }

  const findings = page.getByTestId("final-check-reveal");
  const disputed = findings.locator("article").filter({ hasText: descriptions[0] });
  await disputed.getByRole("button", { name: "Dispute without a reference" }).click();
  await expect(findings.getByTestId("final-check-disputes")).toContainText("1 answer is disputed");
  const confirmed = findings.locator("article").filter({ hasText: descriptions[1] });
  await confirmed.getByRole("button", { name: "Yes — this was extra work" }).click();
  await expect(confirmed.getByTestId("final-check-disposition")).toContainText("added to your extras as a draft");
  await expect(page.getByText("Installed kitchen tiles · draft", { exact: true })).toBeVisible();

  await expect(page.getByText("Invoices are not yet available in the pilot until the invoice rules are approved.")).toBeVisible();
  expect(await post(page, `/api/jobs/${jobId}/customer-invoices`, {}, headers))
    .toEqual({ status: 409, body: { code: "PILOT_INVOICE_POLICY_PENDING" } });
  expect((await admin.query("SELECT 1 FROM app.customer_invoice WHERE tenant_id=$1 AND job_id=$2", [tenant, jobId])).rowCount).toBe(0);
});

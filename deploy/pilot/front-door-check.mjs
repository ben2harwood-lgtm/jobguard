// PILOT-EDGE-3, deploy/pilot/smoke.sh check 5b: the front door serves only the pilot pages.
// smoke.sh pipes this file into the api container (node --input-type=module -), which reaches the front over the
// compose network. Prints "ok", or one line per failure naming the path. Every request has its own deadline and is
// destroyed when it passes, so a stalled answer fails the check instead of hanging the smoke run.
import { request } from "node:http";

const LIMIT_MS = Number(process.env.FRONT_LIMIT_MS ?? 15_000);
const front = { host: process.env.FRONT_HOST ?? "front", port: Number(process.env.FRONT_PORT ?? 8080) };
const id = "00000000-0000-4000-8000-000000000000";
const job = sub => `/jobs/${id}/${sub}`;

// Pilot pages that work: a 2xx page, or a redirect (sign-in).
const works = ["/", "/sign-in", "/today", "/check", "/money", "/more", "/prices", "/firm-details", "/start", "/value", "/jobs",
  "/jobs/new", `/jobs/${id}`, ...["overview", "work", "money", "records", "review", "finish", "value"].map(job),
  "/customer/sign-in", "/customer/quote", "/customer/extras", "/design/assets/logo-mark.png", "/local-speech/manifest.json",
  // PILOT-PAGES (#1793): opens in pilot only to say forwarding isn't switched on; reads and receives nothing.
  "/inbound-mail"];
// Open at the front door, but Next answers its own 404 in pilot today: the page is still synthetic_demo-only (crew,
// accounts, customer import, RAMS, snags, walk, handover), behind its own switch (Friday update), not
// built yet (customer Friday), a made-up handover token, or a file the app doesn't ship. Each may work or be Next's
// 404; never the front's refusal and never a server error. Move a path to `works` once its page opens in pilot.
const openNextNotFound = ["/crew", "/customers/import", "/accounts",
  ...["rams", "snags", "walk", "friday-update", "handover"].map(job), "/customer/friday", `/handover/${id}`, "/favicon.ico", "/robots.txt"];
// API entries the pilot pages use, with what each answers a request with no session or token.
const api = [["GET", "/api/customer-portal/read", [405]], ["GET", "/api/v2-backend/auth/session", [401]]];
const closed = ["/demo-s", "/demo-s/trial", "/northside", "/practice-company", "/practice-bank", `/practice/${id}`, "/classic",
  "/admin/contractor", "/contractor/dashboard", "/supplier-fixtures", "/customer/extra-approvals", `/customer/jobs/${id}`,
  `/extra-approval/${id}/${id}`, `/jobs/${id}/shadow-journey`, `/jobs/${id}/direct-debit-practice`, "/v2-mock", "/meter",
  "/plans", "/reply/x", "/site/extra", "/api/customer-portal/messages", "/api/northside/x", "/a-page-added-later"];
// Sent exactly as written (no client normalises ".." here): each must be refused by the front, never reach a closed page.
const raw = ["/design/x/../../demo-s", "/handover/x/../../northside", "/local-speech/%2e%2e/classic", "/design/..%2fdemo-s",
  "/handover/x\\..\\..\\demo-s", "/./demo-s", "/handover/%2E%2E/%2E%2E/demo-s"];

/** One request to the front, path as given, with a deadline: { status, refused } or { error }. */
function probe(path, method = "GET") {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const req = request({ ...front, path, method }, res => {
      res.on("data", () => undefined);
      res.on("end", () => finish({ status: res.statusCode, refused: res.headers["x-pilot-front"] === "refused" }));
      res.on("error", error => finish({ error: error.message }));
    });
    const timer = setTimeout(() => { req.destroy(); finish({ error: `no complete answer in ${LIMIT_MS / 1000} s` }); }, LIMIT_MS);
    req.on("error", error => finish({ error: error.message }));
    req.end();
  });
}

/** The one classifier both kinds of check use: the front's own refusal is a 404 carrying its marker. */
const refusedByFront = result => result.status === 404 && result.refused === true;
const served = status => (status >= 200 && status < 300) || [301, 302, 303, 307, 308].includes(status);

const bad = [];
const check = async (path, method, accept, what) => {
  const result = await probe(path, method);
  if (result.error) bad.push(`${path}: ${result.error}`);
  else if (!accept(result)) bad.push(`${what}: ${path} answered ${result.status}${result.refused ? " (refused by the front)" : ""}`);
};
// All at once, so even a front that stalls everything reports every path within one deadline.
await Promise.all([
  ...works.map(path => check(path, "GET", r => !r.refused && served(r.status), "should be a working page")),
  ...openNextNotFound.map(path => check(path, "GET", r => !r.refused && (served(r.status) || r.status === 404), "should be open")),
  ...api.map(([method, path, statuses]) => check(path, method, r => !r.refused && statuses.includes(r.status), `should answer ${statuses.join("/")}`)),
  ...closed.map(path => check(path, "GET", refusedByFront, "should be refused by the front")),
  ...raw.map(path => check(path, "GET", refusedByFront, "raw path should be refused by the front")),
]);
console.log(bad.length ? bad.join("; ") : "ok");

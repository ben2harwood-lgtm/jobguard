// CW-46 follow-up: every /api/v2-backend path the web app calls must have a Next route file.
// In the pilot, Caddy (deploy/pilot/next-routes.caddy, generated from these route files) sends the Next-owned
// paths to web and everything else to the Nest API, whose guard refuses practice sessions outside rehearsal.
// A screen calling a path with no Next route would silently fall through to the API and fail in the pilot.
// Route handlers must also stay in-process: none may forward the request to the API over HTTP.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const webApp = join(root, "apps/web/app");
const routeBase = join(webApp, "api/v2-backend");

function walk(dir) {
  return readdirSync(dir).flatMap(name => {
    if (name === "node_modules") return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}
const posix = path => path.split(sep).join("/");
const isSource = path => /\.(?:ts|tsx)$/u.test(path) && !/\.(?:test|spec)\.(?:ts|tsx)$/u.test(path);

/** Next route files as patterns: a [segment] matches one path segment, a [...segment] one or more. */
function nextRoutes() {
  return walk(routeBase).filter(path => path.endsWith(`${sep}route.ts`)).map(path => {
    const route = posix(relative(routeBase, path)).replace(/\/?route\.ts$/u, "");
    const pattern = route.split("/").map(part =>
      /^\[\.\.\.[^\]]+\]$/u.test(part) ? ".+" : /^\[[^\]]+\]$/u.test(part) ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("/");
    return { route, regex: new RegExp(`^${pattern}$`, "u") };
  });
}

/**
 * Paths web code builds under /api/v2-backend, with each ${...} as one segment. A template stored in a variable
 * (const jobPath = `/api/v2-backend/jobs/${id}`) is followed into the `${jobPath}/suffix` uses in the same file.
 */
function usedPaths() {
  const used = new Map();
  for (const file of walk(webApp).filter(isSource)) {
    if (posix(relative(webApp, file)).startsWith("api/v2-backend/")) continue;
    const text = readFileSync(file, "utf8");
    const add = (path, how) => used.set(path, [...(used.get(path) ?? []), `${posix(relative(root, file))}${how}`]);
    for (const match of text.matchAll(/\/api\/v2-backend\/((?:[^"'`\s?#$]|\$\{[^}]*\})*)/gu)) {
      const path = match[1].replace(/\$\{[^}]*\}/gu, "{id}").replace(/\/$/u, "");
      const holder = text.slice(0, match.index).match(/(?:const|let)\s+(\w+)\s*=\s*`$/u)?.[1];
      const suffixes = holder ? [...text.matchAll(new RegExp(`\\$\\{${holder}\\}(/[^"'\`\\s?#$]*)`, "gu"))].map(m => m[1]) : [];
      // The base path is checked too when the variable itself is requested (passed to a call or concatenated), so
      // fetch(holder) next to `${holder}/x` in the same file is caught. A React dependency list is not a request.
      const bareUse = holder && new RegExp(`\\(\\s*${holder}\\s*[,)]|\\+\\s*${holder}\\b|\\b${holder}\\s*\\+`, "u").test(text.slice(match.index + match[0].length));
      for (const suffix of suffixes) add(`${path}${suffix}`, ` (via ${holder})`);
      if (!holder || suffixes.length === 0 || bareUse) add(path, "");
    }
  }
  return used;
}

test("every /api/v2-backend path used by web code has a Next route file", () => {
  const routes = nextRoutes();
  const used = usedPaths();
  assert.ok(routes.length > 0, "found no Next route files under apps/web/app/api/v2-backend");
  assert.ok(used.size > 0, "found no /api/v2-backend paths in web code");
  const missing = [...used].filter(([path]) => !routes.some(({ regex }) => regex.test(path.replaceAll("{id}", "x"))))
    .map(([path, files]) => `${path}  <- ${files.join(", ")}`);
  assert.deepEqual(missing, [], "these paths have no Next route file, so in the pilot they reach the API and are refused. "
    + "Add a route under apps/web/app/api/v2-backend (then run deploy/pilot/next-api-routes.sh):\n" + missing.join("\n"));
});

/** The route files plus every web source file they import by relative path, followed transitively. */
function routeModules() {
  const seen = new Set(), queue = walk(routeBase).filter(isSource);
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, spec] of readFileSync(file, "utf8").matchAll(/from\s+["'](\.{1,2}\/[^"']+)["']/gu)) {
      const base = join(file, "..", spec);
      const found = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find(path => { try { return statSync(path).isFile(); } catch { return false; } });
      if (found && found.startsWith(webApp) && isSource(found)) queue.push(found);
    }
  }
  return [...seen];
}

test("Next-owned /api/v2-backend route handlers and the web modules they import do not forward over HTTP", () => {
  const offenders = routeModules()
    .filter(file => /\bfetch\s*\(|\bhttps?\.request\s*\(|from\s+["'](?:undici|axios|node:https?)["']|https?:\/\/(?:127\.0\.0\.1|localhost)\b|:3401\b/u.test(readFileSync(file, "utf8")))
    .map(file => posix(relative(root, file)));
  assert.deepEqual(offenders, [], "a v2-backend route handler must call the application in-process, not the API over HTTP");
});

test("the path finder catches an unrouted path and a path built from a variable", () => {
  const routes = nextRoutes();
  const routed = path => routes.some(({ regex }) => regex.test(path));
  assert.equal(routed("jobs/x/work-plan"), true);
  assert.equal(routed("jobs/x/not-a-route"), false);
  assert.equal(routed("jobs/x"), false);
  const used = [...usedPaths().keys()];
  assert.ok(used.includes("jobs/{id}/task-progress"), "variable-built paths are followed");
  assert.ok(!used.includes("jobs/{id}"), "a variable only extended (or listed as a dependency) is not itself a request");
});

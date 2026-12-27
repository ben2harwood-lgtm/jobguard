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
 * Paths a source text builds under /api/v2-backend, each ${...} as one segment. A path stored in a variable
 * (const jobPath = `/api/v2-backend/jobs/${id}`, or a quoted string) is followed into its uses in the same text:
 * `${jobPath}/suffix` and jobPath + "/suffix". The base path is checked too when the variable itself is requested
 * (passed to a call, or concatenated with something that isn't a literal path), so fetch(jobPath) next to
 * `${jobPath}/x` is caught. A React dependency list is not a request. A literal cut short by + (as in
 * "/api/v2-backend/jobs/" + id) is recorded as cut, so it has no route and fails rather than passing unseen.
 * Returns [path, how] pairs.
 */
export function pathsInSource(text) {
  const found = [];
  for (const match of text.matchAll(/\/api\/v2-backend\/((?:[^"'`\s?#$]|\$\{[^}]*\})*)/gu)) {
    const path = match[1].replace(/\$\{[^}]*\}/gu, "{id}").replace(/\/$/u, "");
    const holder = text.slice(0, match.index).match(/(?:const|let|var)\s+(\w+)\s*=\s*["'`]$/u)?.[1];
    const after = text.slice(match.index + match[0].length);
    if (!holder) {
      found.push([path, ""]);
      continue;
    }
    const literal = `(/[^"'\`\\s?#$]*)`;
    const suffixes = [
      ...[...text.matchAll(new RegExp(`\\$\\{${holder}\\}${literal}`, "gu"))].map(m => [m[1], "template"]),
      ...[...text.matchAll(new RegExp(`\\b${holder}\\s*\\+\\s*["'\`]${literal}`, "gu"))].map(m => [m[1], "concatenation"])
    ];
    const bareUse = new RegExp(`\\(\\s*${holder}\\s*[,)]|\\+\\s*${holder}\\b|\\b${holder}\\s*\\+(?!\\s*["'\`]/)`, "u").test(after);
    for (const [suffix, how] of suffixes) found.push([`${path}${suffix}`.replace(/\/$/u, ""), ` (via ${holder}, ${how})`]);
    if (suffixes.length === 0 || bareUse) found.push([path, ""]);
  }
  return found;
}

function usedPaths() {
  const used = new Map();
  for (const file of walk(webApp).filter(isSource)) {
    if (posix(relative(webApp, file)).startsWith("api/v2-backend/")) continue;
    for (const [path, how] of pathsInSource(readFileSync(file, "utf8"))) {
      used.set(path, [...(used.get(path) ?? []), `${posix(relative(root, file))}${how}`]);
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

const webPackage = JSON.parse(readFileSync(join(root, "apps/web/package.json"), "utf8"));
const packages = new Set(Object.keys({ ...webPackage.dependencies, ...webPackage.devDependencies }));
/** A bare import of a package the web app depends on (or node:), which is code outside apps/web/app. */
// Next's own marker modules, which hold no code.
const markers = new Set(["server-only", "client-only"]);
function isPackage(spec) {
  if (spec.startsWith("node:") || markers.has(spec)) return true;
  const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
  return packages.has(name);
}
/** Every module specifier a source text loads: import/export ... from, side-effect import, import(), require(). */
export function importsInSource(text) {
  return [...text.matchAll(/(?:(?<=[\s}*])from|^\s*import|\bimport\s*\(|\brequire\s*\()\s*["']([^"']+)["']/gmu)].map(m => m[1]);
}

/**
 * The route files plus every web source file they import, followed transitively. A relative import is followed;
 * a package import (node:, or one of apps/web's dependencies) is outside this check. Anything else, such as a
 * path alias like "@/lib/proxy", can't be followed, so it is returned as unresolved and the test fails.
 */
function routeModules() {
  const seen = new Set(), unresolved = [], queue = walk(routeBase).filter(isSource);
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of importsInSource(readFileSync(file, "utf8"))) {
      if (!spec.startsWith(".")) {
        if (!isPackage(spec)) unresolved.push(`${posix(relative(root, file))} imports ${spec}`);
        continue;
      }
      const base = join(file, "..", spec);
      const found = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]
        .find(path => { try { return statSync(path).isFile(); } catch { return false; } });
      if (!found) unresolved.push(`${posix(relative(root, file))} imports ${spec}`);
      else if (found.startsWith(webApp) && isSource(found)) queue.push(found);
    }
  }
  return { files: [...seen], unresolved };
}

test("Next-owned /api/v2-backend route handlers and the web modules they import do not forward over HTTP", () => {
  const { files, unresolved } = routeModules();
  assert.deepEqual(unresolved, [], "a route handler imports a module this check can't follow (use a relative import), "
    + "so an HTTP call inside it would go unseen");
  const offenders = files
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

test("the path finder follows concatenation and quoted holders, and fails a literal cut by +", () => {
  const paths = text => pathsInSource(text).map(([path]) => path);
  // Outside review W9 P1: a concatenated suffix on a held path was never checked.
  assert.deepEqual(paths('const endpoint = `/api/v2-backend/jobs/${id}/work-plan`;\nfetch(endpoint + "/not-a-route");'),
    ["jobs/{id}/work-plan/not-a-route"]);
  assert.deepEqual(paths("const endpoint = '/api/v2-backend/jobs/' ;\nfetch(endpoint + '/x/y');").sort(), ["jobs/x/y"]);
  assert.deepEqual(paths('const base = "/api/v2-backend/crew";\nfetch(base + query);').sort(), ["crew"]);
  assert.deepEqual(paths('const p = `/api/v2-backend/jobs/${id}`;\nfetch(`${p}/a`); fetch(p + "/b"); fetch(p);').sort(),
    ["jobs/{id}", "jobs/{id}/a", "jobs/{id}/b"]);
  assert.deepEqual(paths('fetch("/api/v2-backend/jobs/" + id + "/work-plan");'), ["jobs"]);
  const routes = nextRoutes();
  for (const path of ["jobs/x/work-plan/not-a-route", "jobs"]) {
    assert.equal(routes.some(({ regex }) => regex.test(path)), false, `${path} must be unrouted`);
  }
});

test("the import follower sees every way a route can load a helper", () => {
  // Outside review W9 P1: a helper loaded through an alias was never examined.
  assert.deepEqual(importsInSource([
    'import { a } from "./a";', 'export { b } from "../b";', 'import "@/lib/proxy";',
    'const c = await import("~/c");', 'const d = require("#d");', 'import type { E } from "@jobguard/db";'
  ].join("\n")), ["./a", "../b", "@/lib/proxy", "~/c", "#d", "@jobguard/db"]);
  assert.deepEqual(importsInSource('const range = { from: params.get("from"), to: params.get("to") };'), []);
  assert.equal(isPackage("@jobguard/api/workspace"), true);
  assert.equal(isPackage("node:crypto"), true);
  assert.equal(isPackage("next/server"), true);
  assert.equal(isPackage("@/lib/proxy"), false);
  assert.equal(isPackage("~/lib/proxy"), false);
});

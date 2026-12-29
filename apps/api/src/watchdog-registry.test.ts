import ts from "typescript";
import { ExceptionsHandler } from "@nestjs/core/exceptions/exceptions-handler.js";
import { FILTER_CATCH_EXCEPTIONS } from "@nestjs/common/constants.js";
import { claimCommandIdentity, MIGRATION_URLS, type TenantTransaction } from "@jobguard/db";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { PurchaseOrderApplication } from "./purchase-order.application.js";
import { ReadinessApplication } from "./readiness.application.js";
import { jobMutationRegistry, watchdogCommandGuards, watchdogRoutineGuards } from "@jobguard/core";
import { EvidenceError, ProofCommandError, WatchdogError } from "@jobguard/db";
import { ProofApplication, ProofApplicationError, finalizeFailure } from "./proof/proof.application.js";
import { WatchdogExceptionFilter } from "./watchdog.filter.js";
const root = new URL("../../../", import.meta.url);
const watchdogMigration = MIGRATION_URLS.find(url => url.pathname.endsWith("_watchdog_live.sql"))!;

/** A later migration may replace a checked routine. Validate every body while
 * retaining exactly one original definition, so replacement never bypasses the guard check. */
function assertRoutineLiveGuard(sources: readonly string[], routine: string): void {
  const marker = `FUNCTION ${routine}(`;
  const defining = sources.filter(sql => sql.includes(marker));
  expect(defining.filter(sql => sql.includes(`CREATE FUNCTION ${routine}(`))).toHaveLength(1);
  for (const sql of defining) {
    const start = sql.indexOf(marker);
    const body = sql.slice(start, sql.indexOf("END $$;", start));
    const guard = body.indexOf("PERFORM app.require_watchdog_live(j);");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(body.search(/\b(?:INSERT INTO|UPDATE app\.)/u));
  }
}

const MUTATION_VERBS = ["POST", "PUT", "PATCH", "DELETE"] as const;
type Reader = (file: string) => string | undefined;
const bindingNames = (name: ts.BindingName): string[] => ts.isIdentifier(name) ? [name.text]
  : name.elements.flatMap(element => ts.isOmittedExpression(element) ? [] : bindingNames(element.name));
function resolveModule(from: string, specifier: string, read: Reader): string {
  if (!specifier.startsWith(".")) throw new Error(`${from}: cannot statically resolve re-export of "${specifier}"`);
  const base = join(dirname(from), specifier.replace(/\.(?:js|ts)$/u, ""));
  const found = [`${base}.ts`, join(base, "index.ts")].find(candidate => read(candidate) !== undefined);
  if (!found) throw new Error(`${from}: cannot read re-exported module "${specifier}"`);
  return found;
}
/** Mutation verbs a Next route module exports, by TypeScript AST: function, const/let (including destructured),
 * `export { x as VERB }`, `export { VERB } from`, and `export * from` (followed). Comments and strings never count. */
function routeVerbs(file: string, read: Reader, seen = new Set<string>()): string[] {
  if (seen.has(file)) return [];
  seen.add(file);
  const text = read(file);
  if (text === undefined) throw new Error(`cannot read ${file}`);
  const verbs = new Set<string>();
  const add = (name: string) => { if ((MUTATION_VERBS as readonly string[]).includes(name)) verbs.add(name); };
  for (const statement of ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true).statements) {
    const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exported && ts.isFunctionDeclaration(statement) && statement.name) add(statement.name.text);
    if (exported && ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) bindingNames(declaration.name).forEach(add);
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      if (!statement.exportClause) {
        if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) throw new Error(`${file}: unresolvable export *`);
        for (const verb of routeVerbs(resolveModule(file, statement.moduleSpecifier.text, read), read, seen)) verbs.add(verb);
      } else if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) if (!element.isTypeOnly) add(element.name.text);
      }
    }
  }
  return [...verbs];
}
/** `POST /api/x` is keyed by its path alone (the existing registry convention); other verbs as `VERB /api/x`. */
const routeKey = (verb: string, route: string) => verb === "POST" ? route : `${verb} ${route}`;
function routeKeys(files: ReadonlyMap<string, string>): string[] {
  const read: Reader = file => files.get(file);
  const keys: string[] = [];
  for (const file of files.keys()) {
    if (!/(?:^|\/)app\/api\/.*\/route\.ts$/u.test(file)) continue;
    const route = "/api/" + file.split("/app/api/")[1]!.replace(/\/route\.ts$/u, "");
    if (!/^\/api\/(?:v2-backend|jobs|decisions|recovery-cases|customer-portal|contractor\/(?:jobs|work-order-imports|work-orders))(?:\/|$)/u.test(route)
      && route !== "/api/accounting-exports/[sourceId]/route-change") continue;
    for (const verb of routeVerbs(file, read)) keys.push(routeKey(verb, route));
  }
  return keys.sort();
}
const isClassified = (key: string, registry: Readonly<Record<string, string>>) =>
  Object.hasOwn(registry, key) || Object.keys(registry).some(entry => entry.startsWith(`${key}#`));
function assertClassified(keys: readonly string[], registry: Readonly<Record<string, string>>) {
  const missing = keys.filter(key => !isClassified(key, registry));
  if (missing.length) throw new Error(`Unclassified job mutation: ${missing.join(", ")}`);
}
const NEST_VERBS: Readonly<Record<string, string>> = { Post: "POST", Put: "PUT", Patch: "PATCH", Delete: "DELETE", All: "ALL" };
function literalPaths(argument: ts.Expression | undefined, where: string): string[] {
  if (argument === undefined) return [""];
  if (ts.isStringLiteralLike(argument)) return [argument.text];
  if (ts.isArrayLiteralExpression(argument)) return argument.elements.flatMap(element => literalPaths(element, where));
  if (ts.isObjectLiteralExpression(argument)) {
    // Nest reads `path` from the options object. Anything that could hide or override it is refused, never treated as "no path".
    let path: ts.Expression | undefined, seen = 0;
    for (const property of argument.properties) {
      if (ts.isSpreadAssignment(property)) throw new Error(`${where}: a spread in the options cannot be read, so the route prefix cannot be classified`);
      if (ts.isShorthandPropertyAssignment(property)) { if (property.name.text === "path") throw new Error(`${where}: a shorthand path cannot be read, so the route prefix cannot be classified`); continue; }
      const name = property.name;
      if (ts.isComputedPropertyName(name)) throw new Error(`${where}: a computed option key cannot be read, so the route prefix cannot be classified`);
      const text = ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : name.getText();
      if (text !== "path") continue;
      if (++seen > 1) throw new Error(`${where}: path is set more than once and cannot be read, so the route prefix cannot be classified`);
      if (!ts.isPropertyAssignment(property)) throw new Error(`${where}: path is not a plain property and cannot be read`);
      path = property.initializer;
    }
    return literalPaths(path, where);
  }
  throw new Error(`${where}: route path is not a literal, so it cannot be classified`);
}
/** Where a decorator name really comes from: a named, renamed, namespace or one-hop-rebound import. */
type Ref = { module: string | null; name: string };
function importedRefs(tree: ts.SourceFile): { imports: Map<string, Ref>; consts: Map<string, ts.Expression> } {
  const imports = new Map<string, Ref>(), consts = new Map<string, ts.Expression>();
  for (const statement of tree.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.importClause) {
      const module = statement.moduleSpecifier.text, clause = statement.importClause;
      if (clause.name) imports.set(clause.name.text, { module, name: "default" });
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) imports.set(clause.namedBindings.name.text, { module, name: "*" });
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const element of clause.namedBindings.elements) imports.set(element.name.text, { module, name: (element.propertyName ?? element.name).text });
    }
    if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name) && declaration.initializer) consts.set(declaration.name.text, declaration.initializer);
  }
  return { imports, consts };
}
function resolveRef(node: ts.Expression, tables: ReturnType<typeof importedRefs>, depth = 0): Ref | null {
  if (depth > 8) return null;
  if (ts.isIdentifier(node)) {
    const imported = tables.imports.get(node.text);
    if (imported) return imported;
    const bound = tables.consts.get(node.text);
    if (bound && (ts.isIdentifier(bound) || ts.isPropertyAccessExpression(bound))) return resolveRef(bound, tables, depth + 1);
    return { module: null, name: node.text };
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const namespace = resolveRef(node.expression, tables, depth + 1);
    return namespace?.name === "*" ? { module: namespace.module, name: node.name.text } : { module: null, name: node.getText() };
  }
  return null;
}
type Resolved = { kind: "controller" | "verb" | "other"; verb?: string | undefined; argument?: ts.Expression | undefined };
/** RequestMapping defaults to GET. Resolve only literal options and an enum member
 * imported from Nest; an unreadable method could hide a mutation and must fail CI. */
function requestMapping(file: string, argument: ts.Expression | undefined, tables: ReturnType<typeof importedRefs>): Resolved {
  const where = `${file} @RequestMapping`;
  if (!argument) return { kind: "other" };
  if (!ts.isObjectLiteralExpression(argument)) throw new Error(`${where}: cannot read non-literal mapping options`);
  // Also validates path keys, spreads and computed keys, even for a read-only method.
  literalPaths(argument, where);
  let method: ts.Expression | undefined;
  for (const property of argument.properties) {
    if (ts.isSpreadAssignment(property)) throw new Error(`${where}: cannot read spread options`);
    const name = property.name;
    if (ts.isComputedPropertyName(name)) throw new Error(`${where}: cannot read a computed method key`);
    const key = ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : name.getText();
    if (key !== "method") continue;
    if (method || !ts.isPropertyAssignment(property)) throw new Error(`${where}: cannot read duplicate or shorthand method options`);
    method = property.initializer;
  }
  if (!method) return { kind: "other" };
  if (!ts.isPropertyAccessExpression(method)) throw new Error(`${where}: cannot read the mapping method; use RequestMethod.<verb>`);
  const ref = resolveRef(method.expression, tables), verb = method.name.text;
  if (ref?.module !== "@nestjs/common" || ref.name !== "RequestMethod" || !["GET", "HEAD", "OPTIONS", ...MUTATION_VERBS, "ALL", "SEARCH", "QUERY"].includes(verb))
    throw new Error(`${where}: cannot resolve the mapping method to Nest's RequestMethod`);
  if ([...MUTATION_VERBS, "ALL"].some(mutation => mutation === verb)) return { kind: "verb", verb, argument };
  return { kind: "other" };
}
/** Resolve a class or method decorator by its import. Only @nestjs packages are trusted; anything else (a local or
 * imported wrapper, a computed decorator) could hide a route, so it fails closed instead of being skipped. */
function resolveDecorator(file: string, decorator: ts.Decorator, tables: ReturnType<typeof importedRefs>): Resolved {
  const call = ts.isCallExpression(decorator.expression) ? decorator.expression : undefined;
  const callee = call ? call.expression : decorator.expression;
  const ref = resolveRef(callee, tables);
  if (!ref || ref.module === null || !ref.module.startsWith("@nestjs/")) throw new Error(`${file}: cannot tell whether @${callee.getText()} declares a route; use the @nestjs/common decorators directly`);
  if (ref.module !== "@nestjs/common") return { kind: "other" };
  if (ref.name === "Controller") return { kind: "controller", argument: call?.arguments[0] };
  if (ref.name === "RequestMapping") return requestMapping(file, call?.arguments[0], tables);
  if (NEST_VERBS[ref.name]) return { kind: "verb", verb: NEST_VERBS[ref.name]!, argument: call?.arguments[0] };
  return { kind: "other" };
}
const decoratorsOf = (node: ts.Node) => ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
/** Nest mutation routes in any class whose decorators resolve to @nestjs/common's Controller, whatever the file is called. */
function nestKeys(file: string, text: string): string[] {
  const keys: string[] = [];
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true), tables = importedRefs(tree);
  const visit = (node: ts.Node) => {
    if (ts.isClassDeclaration(node)) {
      const controller = decoratorsOf(node).map(decorator => resolveDecorator(file, decorator, tables)).find(resolved => resolved.kind === "controller");
      const bases = node.heritageClauses?.filter(clause => clause.token === ts.SyntaxKind.ExtendsKeyword).flatMap(clause => clause.types) ?? [];
      // An undecorated subclass can inherit Controller metadata as well as methods.
      // This scanner is per file, so imported/mixin bases cannot safely be resolved.
      // Fail closed on inheritance, allowing only the unshadowed intrinsic Error
      // used by domain errors (which cannot carry Nest controller metadata).
      for (const base of bases) {
        const intrinsicError = ts.isIdentifier(base.expression) && base.expression.text === "Error"
          && !tables.imports.has("Error") && !tables.consts.has("Error")
          && !tree.statements.some(statement => ts.isClassDeclaration(statement) && statement.name?.text === "Error");
        if (controller || !intrinsicError) throw new Error(`${file}: controller inheritance cannot be classified; declare controller routes directly`);
      }
      if (controller) {
        const prefixes = literalPaths(controller.argument, `${file} @Controller`);
        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member)) continue;
          for (const decorator of decoratorsOf(member)) {
            const resolved = resolveDecorator(file, decorator, tables);
            if (resolved.kind !== "verb") continue;
            for (const prefix of prefixes) for (const sub of literalPaths(resolved.argument, `${file} @${resolved.verb}`)) {
              const route = "/" + [prefix, sub].filter(Boolean).join("/").replace(/^\/+/u, "");
              keys.push(`nest:${resolved.verb === "POST" ? "" : `${resolved.verb} `}${route}`);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return keys;
}
const inJobScope = (key: string) => { const route = key.replace(/^nest:(?:[A-Z]+ )?/u, ""); return route.startsWith("/customer-portal/") || route.includes("jobs") || route.startsWith("/decisions") || route.startsWith("/recovery-cases") || /^\/contractor\/(?:work-order-imports|work-orders)(?:\/|$)/u.test(route); };
async function readTree(url: URL, accept: (name: string) => boolean): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const entry of await readdir(url, { withFileTypes: true })) {
    const child = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, url);
    if (entry.isDirectory()) for (const [name, text] of await readTree(child, accept)) files.set(name, text);
    else if (accept(entry.name)) files.set(fileURLToPath(child), await readFile(child, "utf8"));
  }
  return files;
}
describe("CH-2 command coverage and lock order", () => {
  it("ENT-2 refuses an unclassified contractor import through both transport scans, excluding tenant administration and SoR imports", () => {
    const files = new Map([
      ["/x/app/api/contractor/work-order-imports/route.ts", "export async function POST() {}"],
      ["/x/app/api/contractor/work-orders/[workOrderId]/revisions/route.ts", "export async function PUT() {}"],
      ["/x/app/api/contractor/jobs/[id]/unclassified/route.ts", "export async function PATCH() {}"],
      ["/x/app/api/contractor/sor-versions/route.ts", "export async function POST() {}"],
      ["/x/app/api/contractor/commands/route.ts", "export async function POST() {}"],
    ]);
    const next = routeKeys(files);
    expect(next).toEqual(["/api/contractor/work-order-imports", "PATCH /api/contractor/jobs/[id]/unclassified", "PUT /api/contractor/work-orders/[workOrderId]/revisions"]);
    // The real registry now classifies the import (below); to prove the scans still refuse an unclassified one, take that entry away.
    const unclassified = Object.fromEntries(Object.entries(jobMutationRegistry).filter(([key]) => !key.includes("contractor/work-order-imports")));
    expect(jobMutationRegistry["/api/contractor/work-order-imports"]).toBe("pre_live_allowed");
    expect(jobMutationRegistry["nest:/contractor/work-order-imports"]).toBe("pre_live_allowed");
    expect(() => assertClassified(next, unclassified)).toThrow("Unclassified job mutation");
    const nest = nestKeys("contractor-import.ts", 'import { Controller, Post } from "@nestjs/common"; @Controller("contractor") class C { @Post("work-order-imports") importOrders() {} @Post("sor-versions") importRates() {} @Post("commands") administer() {} }').filter(inJobScope);
    expect(nest).toEqual(["nest:/contractor/work-order-imports"]);
    expect(() => assertClassified(nest, unclassified)).toThrow("Unclassified job mutation: nest:/contractor/work-order-imports");
    expect(() => assertClassified(next, { ...unclassified, "/api/contractor/work-order-imports": "pre_live_allowed", "PATCH /api/contractor/jobs/[id]/unclassified": "watchdog_live_only", "PUT /api/contractor/work-orders/[workOrderId]/revisions": "watchdog_live_only" })).not.toThrow();
    expect(() => assertClassified(nest, { ...unclassified, "nest:/contractor/work-order-imports": "pre_live_allowed" })).not.toThrow();
  });
  it("discovers the source-scoped accounting route change and refuses it without classification", () => {
    const route = "/api/accounting-exports/[sourceId]/route-change";
    const found = routeKeys(new Map([[`/x/app${route}/route.ts`, "export async function POST() {} export async function GET() {}"]]));
    expect(found).toEqual([route]);
    expect(() => assertClassified(found, {})).toThrow("Unclassified job mutation");
    expect(jobMutationRegistry[route]).toBe("post_live_billing");
  });
  it("refuses unclassified v2-backend mutations and ignores read-only routes", () => {
    const route = "/api/v2-backend/jobs/[id]/new-action";
    const found = routeKeys(new Map([
      [`/x/app${route}/route.ts`, "export async function POST() {}"],
      ["/x/app/api/v2-backend/summary/route.ts", "export function GET() {}"],
      ["/x/app/api/v2-backend/crew/new-action/route.ts", "export const PATCH = handler;"],
    ]));
    expect(found).toEqual([route, "PATCH /api/v2-backend/crew/new-action"]);
    expect(() => assertClassified(found, jobMutationRegistry)).toThrow(`Unclassified job mutation: ${route}`);
  });
  it("fails when any job mutation route is unclassified", async () => {
    const found = routeKeys(await readTree(new URL("apps/web/app/api/", root), name => name === "route.ts"));
    expect(found.length).toBeGreaterThan(30);
    // These POSTs manage firm data or preview inputs without changing a job.
    // Require an exact key so new routes and additional verbs still need classification.
    const nonJobPosts = [
      "/api/v2-backend/crew",
      "/api/v2-backend/crew/availability",
      "/api/v2-backend/crew/cost-rates",
      "/api/v2-backend/crew/import",
      "/api/v2-backend/customers/import",
      "/api/v2-backend/customers/import/preview",
      "/api/v2-backend/firm/invoice-number-run",
      "/api/v2-backend/firm/vat-registration",
      "/api/v2-backend/price-book",
      "/api/v2-backend/price-book/import",
      "/api/v2-backend/price-book/price",
    ];
    expect(found).toEqual(expect.arrayContaining(nonJobPosts));
    assertClassified(found.filter(key => !nonJobPosts.includes(key)), jobMutationRegistry);
    // Every classified route is a real one: no stale entry may hide behind the registry.
    const classified = Object.keys(jobMutationRegistry).filter(key => key.startsWith("/api/") && !key.includes("#") || /^(?:PUT|PATCH|DELETE) \/api\//u.test(key));
    expect(found.filter(key => classified.includes(key))).toEqual(classified.sort());
    expect(Object.hasOwn(jobMutationRegistry, "/api/jobs/[id]/unclassified-site-message")).toBe(false);
  });
  it("discovers every mutation verb and export form, so an unclassified PATCH, PUT or DELETE fails", () => {
    const run = (source: string, extra: Record<string, string> = {}) => routeVerbs("/x/app/api/jobs/[id]/route.ts", file => file === "/x/app/api/jobs/[id]/route.ts" ? source : extra[file]).sort();
    expect(run("export async function PATCH() {}")).toEqual(["PATCH"]);
    expect(run("export function PUT() {}\nexport async function DELETE() {}\nexport function GET() {}")).toEqual(["DELETE", "PUT"]);
    expect(run("export const PATCH = async () => {};\nexport let POST = handler;")).toEqual(["PATCH", "POST"]);
    expect(run("const handler = () => {};\nexport { handler as DELETE, handler as GET };")).toEqual(["DELETE"]);
    expect(run("export const { PATCH, POST: renamed } = handlers;")).toEqual(["PATCH"]);
    expect(run("export const { POST, PUT } = handlers;")).toEqual(["POST", "PUT"]);
    expect(run('export { PATCH } from "./impl";')).toEqual(["PATCH"]);
    expect(run('export * from "./impl";', { "/x/app/api/jobs/[id]/impl.ts": "export function DELETE() {}" })).toEqual(["DELETE"]);
    expect(run("// export function PATCH() {}\nconst text = 'export function PUT() {}';\nexport function GET() {}")).toEqual([]);
    expect(() => run('export * from "some-package";')).toThrow(/cannot statically resolve/u);
    const registry: Readonly<Record<string, string>> = { "/api/jobs/[id]/site-message": "watchdog_live_only" };
    const files = new Map([["/x/app/api/jobs/[id]/site-message/route.ts", "export async function POST() {}"], ["/x/app/api/jobs/[id]/site-note/route.ts", "export async function PATCH() {}"]]);
    expect(routeKeys(files)).toEqual(["/api/jobs/[id]/site-message", "PATCH /api/jobs/[id]/site-note"]);
    expect(() => assertClassified(routeKeys(files), registry)).toThrow("PATCH /api/jobs/[id]/site-note");
    expect(() => assertClassified(routeKeys(files), { ...registry, "PATCH /api/jobs/[id]/site-note": "watchdog_live_only" })).not.toThrow();
  });
  it("discovers every Nest mutation decorator in any controller file, so an unclassified one fails", () => {
    const NEST = 'import { Controller, Get, Post, Put, Patch, Delete, All } from "@nestjs/common"; ';
    const keys = (source: string) => nestKeys("x.ts", NEST + source).sort();
    expect(keys('@Controller("jobs/:id/a") class A { @Patch("b") p() {} @Put() u() {} @Delete(":x") d() {} @Get("g") g() {} @Post("c") c() {} @All("z") z() {} }'))
      .toEqual(["nest:/jobs/:id/a/c", "nest:ALL /jobs/:id/a/z", "nest:DELETE /jobs/:id/a/:x", "nest:PATCH /jobs/:id/a/b", "nest:PUT /jobs/:id/a"]);
    expect(keys('@Controller({ path: "jobs" }) export class B { @Put(["m", "n"]) u() {} }')).toEqual(["nest:PUT /jobs/m", "nest:PUT /jobs/n"]);
    expect(keys('@Controller() class C { @Patch("jobs/:id/q") p() {} }')).toEqual(["nest:PATCH /jobs/:id/q"]);
    expect(keys('class NotAController { @Patch("jobs/:id/q") p() {} }')).toEqual([]);
    expect(() => nestKeys("x.ts", NEST + "const P = 'jobs'; @Controller(P) class D { @Post() p() {} }")).toThrow(/not a literal/u);
    expect(() => nestKeys("x.ts", NEST + '@Controller("jobs") class E { @Patch(`${id}`) p() {} }')).toThrow(/not a literal/u);
    const registry: Readonly<Record<string, string>> = { "nest:/jobs/:id/a": "watchdog_live_only" };
    expect(() => assertClassified(keys('@Controller("jobs/:id") class F { @Patch("a") p() {} }'), registry)).toThrow("nest:PATCH /jobs/:id/a");
  });
  it("resolves aliased, namespaced and re-bound Nest decorators, and refuses ones it cannot resolve", () => {
    const keys = (source: string) => nestKeys("x.ts", source).sort();
    const registry: Readonly<Record<string, string>> = { "nest:/jobs/:id/a": "watchdog_live_only" };
    // Renamed imports.
    expect(keys('import { Controller as Route, Patch as EditSiteFact, Post as Create } from "@nestjs/common"; @Route("jobs/:id/site") class A { @EditSiteFact("fact") e() {} @Create("note") c() {} }'))
      .toEqual(["nest:/jobs/:id/site/note", "nest:PATCH /jobs/:id/site/fact"]);
    expect(() => assertClassified(keys('import { Controller, Patch as EditSiteFact } from "@nestjs/common"; @Controller("jobs/:id") class B { @EditSiteFact("a") e() {} }'), registry)).toThrow("nest:PATCH /jobs/:id/a");
    // Namespace import, aliased namespace, and a local const alias (one or more hops).
    expect(keys('import * as Nest from "@nestjs/common"; @Nest.Controller("jobs/:id/n") class C { @Nest.Delete(":x") d() {} @Nest.Get("g") g() {} }')).toEqual(["nest:DELETE /jobs/:id/n/:x"]);
    expect(keys('import { Controller, Put } from "@nestjs/common"; const Replace = Put; const Swap = Replace; @Controller("jobs/:id/r") class D { @Swap("z") s() {} }')).toEqual(["nest:PUT /jobs/:id/r/z"]);
    // Non-HTTP decorators from Nest packages are ignored; a Get alias is not a mutation.
    expect(keys('import { Controller, Get as Read } from "@nestjs/common"; import { ApiOperation as Doc } from "@nestjs/swagger"; @Controller("jobs/:id/g") class E { @Read("r") @Doc({ summary: "x" }) r() {} }')).toEqual([]);
    // @Controller({...}): a quoted "path" key is the same key; spreads, computed keys, shorthand and duplicate paths cannot be read, so they fail closed.
    const NESTED = 'import { Controller, Post } from "@nestjs/common"; ';
    expect(keys(NESTED + '@Controller({ "path": "jobs/:id/new-fact" }) class L { @Post() p() {} }')).toEqual(["nest:/jobs/:id/new-fact"]);
    expect(keys(NESTED + "@Controller({ 'path': ['jobs/a', 'jobs/b'], version: '1' }) class M { @Post('x') p() {} }")).toEqual(["nest:/jobs/a/x", "nest:/jobs/b/x"]);
    expect(keys(NESTED + '@Controller({ version: "1" }) class N { @Post("jobs/:id/y") p() {} }')).toEqual(["nest:/jobs/:id/y"]);
    expect(() => assertClassified(keys(NESTED + '@Controller({ "path": "jobs/:id/new-fact" }) class O { @Post() p() {} }'), registry)).toThrow("nest:/jobs/:id/new-fact");
    for (const [label, controller] of [
      ["spread", '{ ...options }'], ["spread after path", '{ path: "jobs/:id/a", ...options }'], ["computed key", '{ ["path"]: "jobs/:id/a" }'],
      ["computed identifier key", '{ [key]: "jobs/:id/a" }'], ["shorthand path", '{ path }'], ["duplicate path", '{ path: "jobs/:id/a", "path": "jobs/:id/b" }'],
      ["template path with substitution", '{ path: `jobs/${id}` }'], ["non-literal path", '{ path: base }'],
    ] as const) expect(() => nestKeys("x.ts", NESTED + `@Controller(${controller}) class P { @Post() p() {} }`), label).toThrow(/cannot be read|not a literal/u);
    // A name that merely looks like a verb but comes from elsewhere is not trusted either way: it fails closed.
    expect(() => nestKeys("x.ts", 'import { Controller } from "@nestjs/common"; import { Patch } from "./my-routing"; @Controller("jobs/:id") class F { @Patch("a") p() {} }')).toThrow(/cannot tell whether/u);
    // Custom wrapper decorators, locally declared or imported, and computed decorators, fail closed on a controller.
    expect(() => nestKeys("x.ts", 'import { Controller } from "@nestjs/common"; import { SiteWrite } from "./wrappers"; @Controller("jobs/:id") class G { @SiteWrite("a") w() {} }')).toThrow(/cannot tell whether/u);
    expect(() => nestKeys("x.ts", 'import { Controller, Patch } from "@nestjs/common"; const Local = () => Patch("a"); @Controller("jobs/:id") class H { @Local() w() {} }')).toThrow(/cannot tell whether/u);
    expect(() => nestKeys("x.ts", 'import { Controller, Patch, Post } from "@nestjs/common"; @Controller("jobs/:id") class I { @(flag ? Patch : Post)("a") w() {} }')).toThrow(/cannot tell whether/u);
    expect(() => nestKeys("x.ts", 'import { Controller } from "@nestjs/common"; import { Route } from "./wrappers"; @Route("jobs/:id") class J { @Patch("a") p() {} }')).toThrow(/cannot tell whether/u);
    // A decorator imported from a Nest package we do not know cannot be an HTTP verb unless it is one we resolve.
    expect(keys('import { Controller } from "@nestjs/common"; import { Cron } from "@nestjs/schedule"; @Controller("jobs/:id/c") class K { @Cron("* * * * *") tick() {} }')).toEqual([]);
  });
  it("round 13: refuses controllers that can expose unclassified inherited mutations", () => {
    const source = 'import { Controller, Post } from "@nestjs/common"; class Base { @Post("site-note") write() {} } @Controller("jobs/:id") class Child extends Base {}';
    expect(() => assertClassified(nestKeys("inherited.ts", source), {})).toThrow(/controller inheritance/u);
    expect(() => nestKeys("external-base.ts", 'import { Controller } from "@nestjs/common"; import { Base } from "./base"; @Controller("jobs/:id") class Child extends Base {}')).toThrow(/controller inheritance/u);
    // Metadata on a decorated base may itself be inherited by an undecorated child.
    expect(() => nestKeys("inherited-controller.ts", 'import { Controller, Post } from "@nestjs/common"; @Controller("jobs/:id") class Base { @Post() write() {} } class Child extends Base {}')).toThrow(/controller inheritance/u);
  });
  it("round 13: discovers RequestMapping mutations and rejects an unclassified one", () => {
    const NEST = 'import { Controller, RequestMapping, RequestMethod } from "@nestjs/common"; ';
    const keys = (body: string) => nestKeys("mapping.ts", NEST + `@Controller("jobs/:id") class A { ${body} }`).sort();
    expect(() => assertClassified(keys('@RequestMapping({ path: "site-note", method: RequestMethod.POST }) write() {}'), {})).toThrow("nest:/jobs/:id/site-note");
    expect(keys('@RequestMapping({ path: ["a", "b"], method: RequestMethod.PATCH }) write() {}')).toEqual(["nest:PATCH /jobs/:id/a", "nest:PATCH /jobs/:id/b"]);
    expect(keys('@RequestMapping({ method: RequestMethod.PUT }) write() {}')).toEqual(["nest:PUT /jobs/:id"]);
    expect(keys('@RequestMapping({ path: "x", method: RequestMethod.DELETE }) write() {}')).toEqual(["nest:DELETE /jobs/:id/x"]);
    expect(keys('@RequestMapping({ method: RequestMethod.ALL }) write() {}')).toEqual(["nest:ALL /jobs/:id"]);
    expect(keys('@RequestMapping() read() {} @RequestMapping({ path: "read", method: RequestMethod.GET }) other() {}')).toEqual([]);
    expect(nestKeys("aliased.ts", 'import * as Nest from "@nestjs/common"; const MapRoute = Nest.RequestMapping; @Nest.Controller("jobs/:id") class A { @MapRoute({ "path": "x", "method": Nest.RequestMethod.POST }) write() {} }')).toEqual(["nest:/jobs/:id/x"]);
  });
  it.each([
    "options", '{ ...options }', '{ method }', '{ method: selected }', '{ method: RequestMethod[verb] }',
    '{ ["method"]: RequestMethod.POST }', '{ method: RequestMethod.GET, method: RequestMethod.POST }',
    '{ path: "x", method: RequestMethod.POST, ...options }', '{ method: Fake.POST }',
  ])("round 13: indeterminate RequestMapping arguments fail closed: %s", argument => {
    const source = 'import { Controller, RequestMapping, RequestMethod } from "@nestjs/common"; ' + `@Controller("jobs/:id") class A { @RequestMapping(${argument}) write() {} }`;
    expect(() => nestKeys("indeterminate.ts", source)).toThrow(/RequestMapping.*cannot/u);
  });
  it("classifies standalone job mutations and dispatcher command literals too", async () => {
    const files = new Map([...await readTree(new URL("apps/api/src/", root), name => name.endsWith(".ts") && !name.endsWith(".test.ts")), ...await readTree(new URL("packages/db/src/", root), name => name.endsWith(".ts") && !name.endsWith(".test.ts"))]);
    const found: string[] = [];
    for (const [file, source] of files) {
      for (const match of source.matchAll(/commandType\s*:\s*"([^"]+)"/gu)) expect(jobMutationRegistry[`command:${match[1]}`]).toBeDefined();
      found.push(...nestKeys(file, source).filter(inJobScope));
    }
    expect(found.length).toBeGreaterThan(25);
    assertClassified(found, jobMutationRegistry);
    expect(found.sort()).toEqual([...new Set(Object.keys(jobMutationRegistry).filter(key => key.startsWith("nest:")).map(key => key.replace(/#[^#]+$/u, "")))].sort());
  });
  it("new public mutations in watchdog modules cannot omit classification and the guard", async () => {
    for(const file of new Set(watchdogCommandGuards.map(entry=>entry.file))) {
      const source=await readFile(new URL(`packages/db/src/${file}`,root),"utf8");
      const tree=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true);
      const visit=(node:ts.Node) => {
        if(ts.isMethodDeclaration(node)&&node.body&&!node.modifiers?.some(m=>m.kind===ts.SyntaxKind.PrivateKeyword)) {
          const body=node.body.getText(tree),name=node.name.getText(tree);
          if(/\b(?:INSERT INTO|UPDATE app\.)/u.test(body)) {
            const exception=jobMutationRegistry[`method:${file}#${name}`];
            if(!exception) {
              expect(body,`${file} ${name} must guard its write`).toContain("await requireLiveJob(");
              if(!["linkAndAssertProof","registerPreview"].includes(name)) expect(watchdogCommandGuards.some(entry=>entry.file===file&&entry.method===name)).toBe(true);
            }
          }
        }
        ts.forEachChild(node,visit);
      };
      visit(tree);
    }
  });
  it.each(watchdogCommandGuards)("$file $method guards every write transaction before all business locks and audit", async entry => {
    const text = await readFile(new URL(`packages/db/src/${entry.file}`, root), "utf8");
    const start = text.indexOf(`async ${entry.method}(`);
    expect(start).toBeGreaterThan(-1);
    const end = text.slice(start + 6).search(/\b(?:private )?async \w+\(/u);
    const body = end < 0 ? text.slice(start) : text.slice(start, start + 6 + end);
    expect(body.match(/await requireLiveJob\(/gu)).toHaveLength(entry.calls);
    const guard = body.indexOf("await requireLiveJob(");
    for (const lock of ["FOR UPDATE", "pg_advisory_xact_lock", "appendAuditBatch("]) {
      const position = body.indexOf(lock);
      if (position >= 0) expect(guard).toBeLessThan(position);
    }
    const afterAudit = body.split("appendAuditBatch(").slice(1).join("");
    expect(afterAudit).not.toMatch(/FOR (?:UPDATE|SHARE)|pg_advisory_xact_lock/u);
  });
  it.each(watchdogRoutineGuards)("$file $method: its checked routine $routine takes the live guard before its first write", async entry => {
    const repository = await readFile(new URL(`packages/db/src/${entry.file}`, root), "utf8");
    expect(repository).toContain(`SELECT ${entry.routine}(`);
    const sources = await Promise.all(MIGRATION_URLS.map(url => readFile(url, "utf8")));
    assertRoutineLiveGuard(sources, entry.routine);
  });
  it("checks original and replacement live guards independently without assuming one migration body", () => {
    const routine = "app.synthetic_guard_regression";
    const original = `CREATE FUNCTION ${routine}(j uuid) RETURNS void AS $$ BEGIN
      PERFORM app.require_watchdog_live(j);
      INSERT INTO app.synthetic_fixture VALUES(j);
    END $$;`;
    const replacement = original.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION");
    expect(() => assertRoutineLiveGuard([original, replacement], routine)).not.toThrow();
    // A good predecessor cannot conceal a replacement that writes before its guard,
    // and a good replacement cannot conceal an unsafe predecessor.
    const lateGuard = (sql: string) => sql.replace("PERFORM app.require_watchdog_live(j);", "")
      .replace("END $$;", "PERFORM app.require_watchdog_live(j); END $$;");
    expect(() => assertRoutineLiveGuard([original, lateGuard(replacement)], routine)).toThrow();
    expect(() => assertRoutineLiveGuard([lateGuard(original), replacement], routine)).toThrow();
    expect(() => assertRoutineLiveGuard([original, replacement.replace("PERFORM app.require_watchdog_live(j);", "")], routine)).toThrow();
    expect(() => assertRoutineLiveGuard([replacement], routine)).toThrow();
    expect(() => assertRoutineLiveGuard([original, original, replacement], routine)).toThrow();
  });
  it("CH-4 finish/cancel retain SHARE locks and serialize facts before checking revision", async () => {
    const sql = await readFile(new URL("packages/db/migrations/0201_job_work_state_commands.sql", root), "utf8");
    const body = sql.slice(sql.indexOf("CREATE FUNCTION app.ch4_work_state_command("), sql.indexOf("CREATE FUNCTION app.ch4_record_work_state("));
    expect(body).toContain("IF action IN('finish','cancel_finish') THEN\n  PERFORM 1 FROM app.job WHERE tenant_id=t AND id=j FOR SHARE;\n ELSE\n  PERFORM 1 FROM app.job WHERE tenant_id=t AND id IN(j,successor) ORDER BY id FOR UPDATE;");
    const serializer = body.indexOf("pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,144))");
    expect(serializer).toBeGreaterThan(-1);
    expect(serializer).toBeLessThan(body.indexOf("IF expected<>revision"));
    const storage = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION app.ch4_storage_integrity()"), sql.indexOf("CREATE FUNCTION app.ch4_require_open("));
    expect(storage).toContain("IF NEW.kind IN('finished_on_site','finished_cancelled') THEN\n    PERFORM 1 FROM app.job WHERE tenant_id=NEW.tenant_id AND id=NEW.job_id FOR SHARE;");
    expect(body.slice(body.indexOf("SET CONSTRAINTS"))).not.toMatch(/FOR (?:UPDATE|SHARE)|pg_advisory_xact_lock/u);
  });
  it("documents 409 without removing earlier successful responses", async () => {
    const spec=JSON.parse(await readFile(new URL("apps/api/openapi.json",root),"utf8"));
    for(const [key,phase] of Object.entries(jobMutationRegistry)) {
      if(!key.startsWith("nest:")||phase!=="watchdog_live_only")continue;
      const path=key.slice(5).replace(/#[^#]+$/u, "").replace(/:([A-Za-z0-9]+)/gu,"{$1}");
      const responses=spec.paths[path]?.post?.responses;
      expect(responses,path).toBeDefined();
      expect(responses["201"],path).toBeDefined();
      expect(responses["409"].content["application/json"].schema.properties.code.enum).toEqual(["JOB_NOT_LIVE", "IDEMPOTENCY_CONFLICT"]);
    }
  });
  it("maps the typed guard failure in the standalone API", () => {
    let status = 0, body: unknown;
    const host = { switchToHttp: () => ({ getResponse: () => ({ status(code: number) { status = code; return { json(value: unknown) { body = value; } }; } }) }) };
    new WatchdogExceptionFilter().catch(new WatchdogError("JOB_NOT_LIVE"), host as never);
    expect(status).toBe(409); expect(body).toEqual({ code: "JOB_NOT_LIVE" });
  });
});

describe("round 10 deployed Next conflict adapters", () => {
  const routes = [
    { path: "purchase-orders/revisions", service: "purchaseOrders", method: "revise", kind: "purchase_order.revise" },
    { path: "supplier-documents/intake", service: "supplierDocuments", method: "intake", kind: "supplier_document.intake" },
    { path: "supplier-documents/receipts", service: "supplierDocuments", method: "receipt", kind: "supplier_document.receipt" },
    { path: "relevance-inbox/decisions/[decisionId]", service: "inboxRelevance", method: "dismiss", kind: "inbox.dismiss" },
    { path: "proof", service: "proof", method: "command", kind: "evidence.begin_upload" },
  ] as const;
  it.each(routes.flatMap(route => ["payload", "kind", "job"].map(change => ({ ...route, change }))))(
    "$path returns Nest's stable 409 for changed $change from the real identity claim", async route => {
      const spec = { tenantId: "11111111-1111-4111-8111-111111111111", commandId: replayCommand,
        jobId: replayJob, kind: route.kind, requestHash: "a".repeat(64) };
      const original = { job_id: route.change === "job" ? otherJob : spec.jobId,
        command_type: route.change === "kind" ? "readiness.record" : spec.kind,
        request_hash: route.change === "payload" ? "b".repeat(64) : spec.requestHash };
      const database = { $client: { query: async (sql: string) => ({
        rows: sql.startsWith("SELECT job_id,command_type,request_hash") ? [original] : [], rowCount: 0,
      }) } } as unknown as TenantTransaction;
      const error = await claimCommandIdentity(database, spec).catch(e => e);
      expect(error).toBeInstanceOf(WatchdogError);
      const nest = dispatchConflict(error);
      expect(nest).toEqual({ status: 409, body: { code: "IDEMPOTENCY_CONFLICT" } });
      const refuse = vi.fn().mockRejectedValue(error);
      routeApplication.current = { [route.service]: { [route.method]: refuse } };
      const handler = await import(fileURLToPath(new URL(`apps/web/app/api/jobs/[id]/${route.path}/route.ts`, root)));
      const body = { commandId: replayCommand, version: "synthetic-conflict-probe.v1" };
      const response = await handler.POST(new Request("https://synthetic.invalid/conflict", { method: "POST", body: JSON.stringify(body) }),
        { params: Promise.resolve({ id: replayJob, decisionId: scopeId }) });
      expect(refuse).toHaveBeenCalledWith(...(route.method === "dismiss" ? [replayJob, scopeId, body] : [replayJob, body]));
      expect({ status: response.status, body: await response.json() }).toEqual(nest);
    },
  );
});

describe("round 10 browser setup and migration portability source checks", () => {
  it("opens the second page by job deep link in its existing session, preserving the changed-job assertion", async () => {
    const source = await readFile(new URL("apps/web/e2e/CH-2.spec.ts", root), "utf8");
    const setup = source.split("const otherPage = await page.context().newPage();")[1]!.split("await otherPage.close();")[0]!;
    expect(setup).not.toContain("openLiveWatchdogJob(otherPage)");
    expect(setup).toContain("await otherPage.goto(`/jobs/${");
    expect(setup).toContain('expect(otherJobId).not.toBe(jobId)');
    expect(setup).toContain('expect(changedJob.status()).toBe(409)');
    expect(setup).toContain('expect(await changedJob.json()).toEqual({ code: "IDEMPOTENCY_CONFLICT" })');
  });
  it.each(["watchdog-migration-owner", "UIWIRE-12", "demo-bootstrap"])("%s selects migration names and uses the registered total", async name => {
    const source = await readFile(new URL(`packages/db/test/${name}.integration.test.ts`, root), "utf8");
    expect(source).not.toMatch(/(?:toHaveLength|toBe)\(45\)|migrations: 45/u);
    expect(source).not.toMatch(/previous\.at\(-1\).*0053/u);
    expect(source).not.toContain('const TARGET = "0096_watchdog_live.sql"');
    expect(source).not.toContain("BETWEEN '0000_tenancy.sql' AND '0096_watchdog_live.sql'");
  });
});

describe("round 11 migration merge-ahead regressions", () => {
  it("registry ordering does not require CH-2 to be the last migration", async () => {
    const source = await readFile(new URL("apps/api/src/watchdog-registry.test.ts", root), "utf8");
    expect(source).not.toMatch(/expect\(names\.at\(-1\)\)\.toBe\(watchdogMigration/u);
    expect(source).not.toMatch(/expect\(sharedIndex\)\.toBeLessThan\(names\.length - 1\)/u);
  });
  it("owner setup applies only the registered prefix before CH-2", async () => {
    const source = await readFile(new URL("packages/db/test/watchdog-migration-owner.integration.test.ts", root), "utf8");
    expect(source).toContain("const previous = MIGRATION_URLS.slice(0, MIGRATION_URLS.indexOf(target))");
    expect(source).not.toMatch(/expect\(\[\.\.\.previous, target\]\)\.toEqual\(MIGRATION_URLS\)/u);
    expect(source).not.toMatch(/expect\(previous\.length \+ 1\)\.toBe\(MIGRATION_URLS\.length\)/u);
    expect(source).not.toMatch(/expect\(name\(MIGRATION_URLS\.at\(-1\)!\)\)\.toBe\(TARGET\)/u);
  });
});

describe("proof finalisation failures", () => {
  it("answers a command id reused with another request as a conflict (409), not an invalid proof (Codex P2 4197412772)", () => {
    const answer = finalizeFailure(new EvidenceError("COMMAND_CONFLICT"));
    expect(answer).toBeInstanceOf(WatchdogError); expect((answer as WatchdogError).code).toBe("IDEMPOTENCY_CONFLICT");
  });
  it("normalizes proof-command replay conflicts to the same stable code", () => {
    const answer = finalizeFailure(new ProofCommandError("COMMAND_CONFLICT"));
    expect(answer).toBeInstanceOf(WatchdogError);
    expect(dispatchConflict(answer)).toEqual({ status: 409, body: { code: "IDEMPOTENCY_CONFLICT" } });
  });
  it("keeps watchdog and proof-command refusals, and treats any other failure as an invalid proof", () => {
    const watchdog = new WatchdogError("JOB_NOT_LIVE"), proof = new ProofCommandError("FORBIDDEN");
    expect(finalizeFailure(watchdog)).toBe(watchdog); expect(finalizeFailure(proof)).toBe(proof);
    for (const error of [new EvidenceError("OBJECT_INVALID", "wrong_hash"), new EvidenceError("UPLOAD_EXPIRED"), new Error("anything else")])
      expect((finalizeFailure(error) as ProofApplicationError).code).toBe("PROOF_INVALID");
  });
});

// Boundary regression: exercise the real claim function and Nest exception dispatch without a socket.
// The query double selects a committed conflicting identity; PostgreSQL races have separate integration coverage.
describe("watchdog identity conflicts at the Nest boundary", () => {
  const spec = { tenantId: "11111111-1111-4111-8111-111111111111", commandId: "22222222-2222-4222-8222-222222222222", jobId: "33333333-3333-4333-8333-333333333333", kind: "readiness.record" as const, requestHash: "a".repeat(64) };
  it.each([
    ["payload", { request_hash: "b".repeat(64) }],
    ["kind", { command_type: "inbox.seed" }],
    ["job", { job_id: "44444444-4444-4444-8444-444444444444" }],
  ])("returns stable HTTP 409 for changed %s", async (_label, changed) => {
    const database = { $client: { query: async (sql: string) => {
      if (sql.startsWith("SELECT job_id,command_type,request_hash")) return { rows: [{ job_id: spec.jobId, command_type: spec.kind, request_hash: spec.requestHash, ...changed }] };
      return { rows: [], rowCount: 0 };
    } } } as unknown as TenantTransaction;
    const error = await claimCommandIdentity(database, spec).catch(e => e as Error);
    if (!(error instanceof Error)) throw new Error(`Expected a conflict, got ${error}`);
    const response = { status: 0, body: undefined as unknown };
    const host = { getArgByIndex: () => response, switchToHttp: () => ({ getResponse: () => ({ status(code: number) { response.status = code; return { json(body: unknown) { response.body = body; } }; } }) }) };
    const handler = new ExceptionsHandler({ isHeadersSent: () => false, reply: (_r: unknown, body: unknown, status: number) => { response.status = status; response.body = body; } } as never);
    const filter = new WatchdogExceptionFilter();
    handler.setCustomFilters([{ func: filter.catch.bind(filter), exceptionMetatypes: Reflect.getMetadata(FILTER_CATCH_EXCEPTIONS, WatchdogExceptionFilter) }]);
    handler.next(error, host as never);
    expect(response).toEqual({ status: 409, body: { code: "IDEMPOTENCY_CONFLICT" } });
    expect(error).toBeInstanceOf(WatchdogError);
  });
  it("refuses a legacy owner conflict with the same typed error", async () => {
    const db = { $client: { query: async (sql: string) => ({ rows: sql.includes("UNION ALL") ? [{ kind: "inbox.seed", job_id: spec.jobId }] : [] }) } } as unknown as TenantTransaction;
    const error = await claimCommandIdentity(db, spec).catch(e => e);
    expect(error).toBeInstanceOf(WatchdogError);
    expect(error).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
  it("keeps the previous-writer id reservation non-blocking after audit", async () => {
    const migration = await readFile(watchdogMigration, "utf8");
    const body = migration.split("CREATE FUNCTION app.reserve_watchdog_command_id()")[1]!.split("END $$;")[0]!;
    expect(body).toMatch(/IF NOT pg_try_advisory_xact_lock\([\s\S]+?RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='23505'/u);
    expect(body).not.toMatch(/PERFORM pg_advisory_xact_lock/u);
  });
});

it("registers every migration once, with CH-2 after the merged SH-1 schema", async () => {
  const names = MIGRATION_URLS.map(url => url.pathname.split("/").at(-1)!);
  const files = (await readdir(new URL("packages/db/migrations/", root))).filter(name => name.endsWith(".sql")).sort();
  expect(names).toEqual(files);
  expect(files).toHaveLength(MIGRATION_URLS.length);
  expect(new Set(names).size).toBe(MIGRATION_URLS.length);
  expect(names.filter(name => name.endsWith("_watchdog_live.sql"))).toHaveLength(1);
  const sharedIndex = names.findIndex(name => name.endsWith("_shared_money_origin.sql"));
  expect(sharedIndex).toBeGreaterThan(-1);
  expect(sharedIndex).toBeLessThan(names.indexOf(watchdogMigration.pathname.split("/").at(-1)!));
  expect(names).toEqual([...names].sort());
});


// Actual applications/repositories and exception dispatch; only PostgreSQL transport and
// synthetic session/bootstrap are doubled. No socket, provider, or database guarantee is implied.
const routeApplication = vi.hoisted(() => ({ current: undefined as unknown, session: "18000000-0000-4000-8000-000000000001" as string | undefined }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => routeApplication.session ? { value: routeApplication.session } : undefined }) }));
vi.mock("../../web/app/lib/synthetic-server", async () => {
  // Load the real helpers; replace only framework/bootstrap dependencies. No socket.
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const { transpileModule, ModuleKind } = await import("typescript");
  const db = await import("@jobguard/db");
  const exports: Record<string, unknown> = {};
  const adapters: Record<string, unknown> = {
    // These transport fixtures are unlinked; pairing adds no identity requirement.
    "./linked-practice-entry": { enforcePracticePair: async () => false },
    // CW-46: the real practice-mode check (rehearsal, or the V2 pilot), not a double.
    "./practice-mode": await import(/* the web source, loaded by URL so it stays outside this package's build */ new URL("../../web/app/lib/practice-mode.ts", import.meta.url).href),
    "server-only": {}, "next/headers": {}, "next/server": { NextResponse: { json: Response.json } },
    "@jobguard/db": db, "@jobguard/api/workspace": {}, "pg": {},
  };
  const source = readFileSync(new URL("../../web/app/lib/synthetic-server.ts", import.meta.url), "utf8");
  runInNewContext(transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS } }).outputText,
    { exports, require: (id: string) => { if (!(id in adapters)) throw new Error(`Unexpected import: ${id}`); return adapters[id]; }, Response });
  return exports;
});
afterEach(() => { vi.unstubAllEnvs(); routeApplication.session = "18000000-0000-4000-8000-000000000001"; });
vi.mock("../../web/app/lib/workspace-server", () => ({ workspaceApplication: () => routeApplication.current }));

function dispatchConflict(error: unknown) {
  if (!(error instanceof Error)) throw new Error("Expected an application refusal");
  const response = { status: 0, body: undefined as unknown };
  const host = { getArgByIndex: () => response, switchToHttp: () => ({ getResponse: () => ({
    status(code: number) { response.status = code; return { json(body: unknown) { response.body = body; } }; }
  }) }) };
  const handler = new ExceptionsHandler({ isHeadersSent: () => false,
    reply: (_r: unknown, body: unknown, status: number) => { response.status = status; response.body = body; }
  } as never);
  const filter = new WatchdogExceptionFilter();
  handler.setCustomFilters([{ func: filter.catch.bind(filter), exceptionMetatypes: Reflect.getMetadata(FILTER_CATCH_EXCEPTIONS, WatchdogExceptionFilter) }]);
  handler.next(error, host as never);
  return response;
}
const replayJob = "33333333-3333-4333-8333-333333333333";
const replayCommand = "22222222-2222-4222-8222-222222222222";
const otherJob = "44444444-4444-4444-8444-444444444444";
const scopeId = "55555555-5555-4555-8555-555555555555";
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function replayPool(select: (sql: string) => object[] | undefined) {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  const statements: string[] = [];
  const ownershipStatements: string[] = [];
  const client = { release: vi.fn(), query: async (sql: string) => {
    statements.push(sql);
    const rows = select(sql);
    if (rows) return { rows, rowCount: rows.length };
    if (/^(?:BEGIN|COMMIT|ROLLBACK|SELECT set_config|SELECT pg_advisory_xact_lock|SELECT app.require_watchdog_live)/u.test(sql)) return { rows: [], rowCount: 0 };
    if (sql === "SELECT name FROM unnest(ARRAY['app.job_diary_entry','app.customer_message_source']) AS source(name) WHERE pg_catalog.to_regclass(name) IS NOT NULL") {
      return { rows: [{ name: "app.job_diary_entry" }, { name: "app.customer_message_source" }], rowCount: 2 };
    }
    if (sql === "SELECT 'JobSource.diary' AS kind, job_id FROM app.job_diary_entry WHERE tenant_id=$1 AND command_id=$2" ||
      sql === "SELECT 'JobSource.customer_message' AS kind, job_id FROM app.customer_message_source WHERE tenant_id=$1 AND command_id=$2") return { rows: [], rowCount: 0 };
    if (sql.includes("UNION ALL")) return { rows: [], rowCount: 0 };
    if (sql.startsWith("INSERT INTO app.watchdog_command_identity")) return { rows: [{ command_id: replayCommand }], rowCount: 1 };
    throw new Error(`Unexpected replay query: ${sql}`);
  } };
  const pool = {
    query: async (sql: string) => {
      expect(sql).toContain("authenticate_practice_session");
      ownershipStatements.push(sql);
      return { rows: [{ tenant_id: "11111111-1111-4111-8111-111111111111", membership_id: "d1500000-0000-4000-8000-000000000003", identity_user_id: "d1500000-0000-4000-8000-000000000001" }] };
    },
    connect: async () => {
      const transaction: string[] = [];
      let ownership = false;
      return { release: vi.fn(), query: async (sql: string) => {
        transaction.push(sql);
        if (sql === "SELECT app.bind_request($1, $2, $3)") return { rows: [], rowCount: 0 };
        if (sql === "SELECT app.current_actor() actor, app.current_tenant() tenant") return {
          rows: [{ actor: "d1500000-0000-4000-8000-000000000003", tenant: "11111111-1111-4111-8111-111111111111" }], rowCount: 1,
        };
        if (sql.includes("practice_session_digest=$3") || sql.startsWith("SELECT id FROM app.evidence")) {
          ownership = true;
          return { rows: [{ id: scopeId }], rowCount: 1 };
        }
        if (ownership || /^(?:BEGIN|SELECT set_config)/u.test(sql)) {
          if (sql === "COMMIT" || sql === "ROLLBACK") ownershipStatements.push(...transaction);
          return { rows: [], rowCount: 0 };
        }
        // Preserve the original command-only trace and all its rollback/write assertions.
        if (statements.length === 0 || statements.at(-1) === "COMMIT" || statements.at(-1) === "ROLLBACK") statements.push(...transaction.slice(0, -1));
        return client.query(sql);
      } };
    },
  } as unknown as Pool;
  return { pool, statements, client, ownershipStatements };
}
function expectRefused(statements: string[]) {
  expect(statements).toContain("ROLLBACK");
  expect(statements).not.toContain("COMMIT");
  expect(statements.filter(sql => /^(?:INSERT|UPDATE|DELETE)/u.test(sql) && !sql.startsWith("INSERT INTO app.watchdog_command_identity"))).toEqual([]);
}

describe("round 9 saved proof response and legacy readiness adapter conflicts", () => {
  it("still returns the exact saved proof response for an identical request", async () => {
    const command = { version: "practice-proof-command.v1", action: "select_generated", commandId: replayCommand, scopeItemId: scopeId, fixture: "completion-photo" };
    const request = { jobId: replayJob, ...command };
    const requestHash = createHash("sha256").update(JSON.stringify(request, Object.keys(request).sort())).digest("hex");
    const saved = { version: "practice-proof-view.v1", jobId: replayJob, decisionId: "original-decision" };
    const { pool, statements } = replayPool(sql => {
      if (sql.startsWith("SELECT 1 FROM app.membership")) return [{}];
      if (sql.startsWith("SELECT job_id,action,request_hash,response")) return [{ job_id: replayJob, action: command.action, request_hash: requestHash, response: saved }];
      return undefined;
    });
    expect(await new ProofApplication(pool, routeApplication.session).command(replayJob, command)).toEqual(saved);
    expect(statements).toContain("COMMIT");
    expect(statements.some(sql => /^(?:INSERT|UPDATE|DELETE)/u.test(sql))).toBe(false);
  });

  it.each(["payload", "job", "action"].flatMap(change => ["Nest", "Next"].map(adapter => ({ change, adapter }))))("saved proof response: changed $change returns 409 through $adapter", async ({ change, adapter }) => {
    const command = { version: "practice-proof-command.v1", action: "select_generated", commandId: replayCommand, scopeItemId: scopeId, fixture: "completion-photo" };
    const original = { jobId: replayJob, ...command };
    const requestHash = createHash("sha256").update(JSON.stringify(original, Object.keys(original).sort())).digest("hex");
    const savedResponse = { version: "practice-proof-view.v1", marker: "first answer must not leak" };
    const { pool, statements } = replayPool(sql => {
      if (sql.startsWith("SELECT 1 FROM app.membership")) return [{}];
      if (sql.startsWith("SELECT job_id,action,request_hash,response")) return [{ job_id: replayJob, action: command.action, request_hash: requestHash, response: savedResponse }];
      return undefined;
    });
    const app = new ProofApplication(pool, routeApplication.session), job = change === "job" ? otherJob : replayJob;
    const request = change === "payload" ? { ...command, scopeItemId: otherJob }
      : change === "action" ? { version: command.version, action: "finalize", commandId: replayCommand, uploadId: scopeId, objectVersionId: "synthetic-version" } : command;
    const error = await app.command(job, request).catch(e => e);
    if (adapter === "Nest") {
      expect(dispatchConflict(error)).toEqual({ status: 409, body: { code: "IDEMPOTENCY_CONFLICT" } });
    } else {
      routeApplication.current = { proof: app };
      const routePath = fileURLToPath(new URL("apps/web/app/api/jobs/[id]/proof/route.ts", root));
      const route = await import(routePath);
      const response = await route.POST(new Request("https://synthetic.invalid/proof", { method: "POST", body: JSON.stringify(request) }), { params: Promise.resolve({ id: job }) });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
    }
    expect(error).toBeInstanceOf(WatchdogError);
    expectRefused(statements);
  });
  it.each((["record", "advance"] as const).flatMap(action => ["Nest", "Next"].map(adapter => ({ action, adapter }))))("legacy readiness $action payload mismatch returns 409 through $adapter", async ({ action, adapter }) => {
    const original = { version: action === "record" ? "readiness-plan.v1" : "readiness-clock.v1", commandId: replayCommand, scenarioNow: "2026-04-08T10:00:00.000Z" };
    const { pool, statements } = replayPool(sql => {
      if (action === "record" && sql.startsWith("SELECT id,payload_hash,revision,job_id FROM app.planned_work_revision")) return [{ id: scopeId, payload_hash: sha({ jobId: replayJob, ...original }), revision: 1, job_id: replayJob }];
      if (action === "advance" && sql.startsWith("SELECT payload_hash,job_id,snapshot_id FROM app.readiness_decision")) return [{ snapshot_id: scopeId, payload_hash: sha({ jobId: replayJob, ...original }), job_id: replayJob }];
      return undefined;
    });
    const app = new ReadinessApplication(pool, routeApplication.session), request = { ...original, scenarioNow: "2026-04-09T10:00:00.000Z" };
    const error = await app[action](replayJob, request).catch(e => e);
    if (adapter === "Nest") {
      expect(dispatchConflict(error)).toEqual({ status: 409, body: { code: "IDEMPOTENCY_CONFLICT" } });
    } else {
      routeApplication.current = { readiness: app };
      const routePath = fileURLToPath(new URL("apps/web/app/api/jobs/[id]/readiness/[action]/route.ts", root));
      const route = await import(routePath);
      const response = await route.POST(new Request("https://synthetic.invalid/readiness", { method: "POST", body: JSON.stringify(request) }), { params: Promise.resolve({ id: replayJob, action: action === "record" ? "plan" : "advance" }) });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
    }
    expect(error).toBeInstanceOf(WatchdogError);
    expectRefused(statements);
  });
  it.each(["foreign job", "dispatcher receipt"])("purchase-order %s replay conflict is typed at the Nest boundary", async conflict => {
    const { pool, statements } = replayPool(sql => {
      if (sql.startsWith("SELECT 1 FROM app.membership")) return [{}];
      if (sql.startsWith("SELECT 1 FROM app.command_receipt c")) return conflict === "foreign job" ? [{}] : [];
      if (sql.startsWith("SELECT request_hash,status,result FROM app.command_receipt")) return [{ request_hash: "different", status: "succeeded", result: { privateOriginal: true } }];
      // LP-5a owns receipt claims and rejects a mismatched prior digest in begin_command.
      if (sql.startsWith("SELECT app.begin_command(")) throw Object.assign(new Error("COMMAND_CONFLICT"), { code: "23505" });
      return undefined;
    });
    const command = { version: "command.v1", commandId: replayCommand, commandType: "purchase_order.place", semanticKey: "synthetic-order",
      actorMembershipId: scopeId, subjectType: "purchase_order", subjectRef: scopeId,
      action: { actionType: "purchase_order.simulate", recipient: "merchant@synthetic.invalid", contentHash: "a".repeat(64), aggregateRevision: 1,
        amountPence: 100, currency: "GBP", policyVersion: "synthetic-po.v1", expiresAt: "2099-01-01T00:00:00.000Z" } };
    const error = await new PurchaseOrderApplication(pool, routeApplication.session).place(replayJob, { version: "purchase-order-placement.v1", command }).catch(e => e);
    expect(dispatchConflict(error)).toEqual({ status: 409, body: { code: "IDEMPOTENCY_CONFLICT" } });
    expect(error).toBeInstanceOf(WatchdogError);
    expect(statements).toContain("ROLLBACK");
    expect(statements).not.toContain("COMMIT");
    expect(statements.some(sql => /^(?:INSERT INTO app\.(?:decision|action_outbox|audit_event)|UPDATE|DELETE)/u.test(sql))).toBe(false);
  });
  it.each(["readiness-repository", "discrepancy-repository", "supplier-match-repository", "supplier-document-repository", "purchase-order-repository", "inbox-relevance-repository"])("%s keeps replay identity conflicts typed", async name => {
    const source = await readFile(new URL(`packages/db/src/${name}.ts`, root), "utf8");
    expect(source).not.toMatch(/new Error\("(?:IDEMPOTENCY_CONFLICT|COMMAND_CONFLICT)"\)/u);
  });
});

// Real AppModule registration and Nest's route exception dispatch, without a listener.
import { Test } from "@nestjs/testing";
import { RouterExceptionFilters } from "@nestjs/core/router/router-exception-filters.js";
import type { ApplicationConfig } from "@nestjs/core/application-config.js";
import type { NestContainer } from "@nestjs/core/injector/container.js";
import { Pool as PoolProvider } from "pg";
import { PracticeAccessError } from "@jobguard/db";
import { AppModule } from "./app.module.js";
import { PracticeErrorsFilter } from "./practice-errors.filter.js";
import { ContractorController } from "./contractor/contractor.controller.js";
import { JobPartiesController, JobPartiesListController } from "./job-parties.controller.js";
import { ProofController } from "./proof/proof.controller.js";
import { PurchaseOrderController } from "./purchase-order.controller.js";
import { SupplierDocumentController } from "./supplier-document.controller.js";
import { SupplierMatchController } from "./supplier-match.controller.js";
import { ThingsToCheckController } from "./things-to-check.controller.js";
import { ReadinessController } from "./readiness.controller.js";
import { InboxRelevanceController } from "./inbox-relevance.controller.js";

const watchdogEndpoints = [
  { path: "proof", service: "proof", method: "get", verb: "GET", run: (pool: Pool, cookie?: string) => new ProofController(pool).get(replayJob, cookie) },
  { path: "proof", service: "proof", method: "command", run: (pool: Pool, cookie?: string) => new ProofController(pool).post(replayJob, {}, cookie) },
  { path: "purchase-orders/revisions", service: "purchaseOrders", method: "revise", run: (pool: Pool, cookie?: string) => new PurchaseOrderController(pool).revise(replayJob, {}, cookie) },
  { path: "purchase-orders/placement", service: "purchaseOrders", method: "place", run: (pool: Pool, cookie?: string) => new PurchaseOrderController(pool).place(replayJob, {}, cookie) },
  { path: "supplier-documents/intake", service: "supplierDocuments", method: "intake", run: (pool: Pool, cookie?: string) => new SupplierDocumentController(pool).intake(replayJob, {}, cookie) },
  { path: "supplier-documents/receipts", service: "supplierDocuments", method: "receipt", run: (pool: Pool, cookie?: string) => new SupplierDocumentController(pool).receipt(replayJob, {}, cookie) },
  { path: "supplier-documents/facts/confirm", service: "supplierDocuments", method: "confirm", run: (pool: Pool, cookie?: string) => new SupplierDocumentController(pool).confirm(replayJob, {}, cookie) },
  { path: "supplier-matches", service: "supplierMatches", method: "view", verb: "GET", run: (pool: Pool, cookie?: string) => new SupplierMatchController(pool).view(replayJob, cookie) },
  { path: "supplier-matches", service: "supplierMatches", method: "create", run: (pool: Pool, cookie?: string) => new SupplierMatchController(pool).create(replayJob, {}, cookie) },
  { path: "supplier-matches/corrections", service: "supplierMatches", method: "correct", run: (pool: Pool, cookie?: string) => new SupplierMatchController(pool).correct(replayJob, {}, cookie) },
  { path: "things-to-check/[action]", action: "evaluate", service: "thingsToCheck", method: "evaluate", run: (pool: Pool, cookie?: string) => new ThingsToCheckController(pool).evaluate(replayJob, {}, cookie) },
  { path: "things-to-check/[action]", action: "review", service: "thingsToCheck", method: "review", run: (pool: Pool, cookie?: string) => new ThingsToCheckController(pool).review(replayJob, {}, cookie) },
  { path: "things-to-check/[action]", action: "supersede-bill", service: "thingsToCheck", method: "supersede", run: (pool: Pool, cookie?: string) => new ThingsToCheckController(pool).supersede(replayJob, {}, cookie) },
  { path: "readiness/[action]", action: "plan", service: "readiness", method: "record", run: (pool: Pool, cookie?: string) => new ReadinessController(pool).plan(replayJob, {}, cookie) },
  { path: "readiness/[action]", action: "advance", service: "readiness", method: "advance", run: (pool: Pool, cookie?: string) => new ReadinessController(pool).advance(replayJob, {}, cookie) },
  { path: "relevance-inbox/[action]", action: "seed", service: "inboxRelevance", method: "seed", run: (pool: Pool, cookie?: string) => new InboxRelevanceController(pool).seed(replayJob, {}, cookie) },
  { path: "relevance-inbox/[action]", action: "budget", service: "inboxRelevance", method: "budget", run: (pool: Pool, cookie?: string) => new InboxRelevanceController(pool).budget(replayJob, {}, cookie) },
  { path: "relevance-inbox/decisions/[decisionId]", service: "inboxRelevance", method: "dismiss", run: (pool: Pool, cookie?: string) => new InboxRelevanceController(pool).dismiss(replayJob, scopeId, {}, cookie) },
];

async function withModuleDispatch(run: (dispatch: (error: unknown) => { status: number; body: unknown }) => Promise<void>) {
  const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PoolProvider).useValue({}).compile();
  const app = module.createNestApplication();
  try {
    await app.init();
    const internals = app as unknown as { config: ApplicationConfig; container: NestContainer };
    expect(internals.config.getGlobalFilters().map(filter => filter.constructor)).toEqual(expect.arrayContaining([PracticeErrorsFilter, WatchdogExceptionFilter]));
    expect(app.get(ContractorController)).toBeInstanceOf(ContractorController);
    expect(app.get(JobPartiesController)).toBeInstanceOf(JobPartiesController);
    expect(app.get(JobPartiesListController)).toBeInstanceOf(JobPartiesListController);
    const controller = app.get(ProofController);
    const handler = new RouterExceptionFilters(internals.container, internals.config, app.getHttpAdapter()).create(controller, controller.post as never, undefined);
    await run(error => {
      if (!(error instanceof Error)) throw new Error("Expected a typed application error");
      const response = { status: 0, body: undefined as unknown };
      const host = { switchToHttp: () => ({ getResponse: () => ({ status(code: number) { response.status = code; return { json(body: unknown) { response.body = body; } }; } }) }) };
      handler.next(error, host as never);
      return response;
    });
  } finally { await app.close(); }
}

it("round 12: real AppModule keeps practice and watchdog global filters scoped to their own error types", async () => {
  expect(Reflect.getMetadata(FILTER_CATCH_EXCEPTIONS, PracticeErrorsFilter)).toEqual([PracticeAccessError]);
  expect(Reflect.getMetadata(FILTER_CATCH_EXCEPTIONS, WatchdogExceptionFilter)).toEqual([WatchdogError]);
  await withModuleDispatch(async dispatch => {
    for (const [code, status] of [["UNAUTHENTICATED", 401], ["NOT_FOUND", 404], ["SYNTHETIC_MODE_REQUIRED", 403]] as const)
      expect(dispatch(new PracticeAccessError(code))).toEqual({ status, body: { code } });
    for (const [code, status] of [["JOB_NOT_LIVE", 409], ["IDEMPOTENCY_CONFLICT", 409], ["JOB_NOT_FOUND", 404]] as const)
      expect(dispatch(new WatchdogError(code))).toEqual({ status, body: { code } });
  });
});

it.each(watchdogEndpoints)("round 12: $path $method maps stranger and missing sessions to 404/401 in Nest and Next", async endpoint => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  await withModuleDispatch(async dispatch => {
    for (const scenario of ["stranger", "missing"] as const) {
      routeApplication.session = scenario === "missing" ? undefined : "18000000-0000-4000-8000-000000000001";
      const query = vi.fn(async (sql: string, _values?: unknown[]) => ({ rows:
        sql.includes("authenticate_practice_session") ? [{ tenant_id: "11111111-1111-4111-8111-111111111111", membership_id: scopeId, identity_user_id: otherJob }]
        :sql === "SELECT app.current_actor() actor, app.current_tenant() tenant"
          ? [{ actor: scopeId, tenant: "11111111-1111-4111-8111-111111111111" }] : [],
      }));
      const connect = vi.fn(async () => ({ query, release: vi.fn() }));
      const pool = { query, connect } as unknown as Pool;
      const cookie = routeApplication.session ? `jg_session=${routeApplication.session}` : undefined;
      const error = await endpoint.run(pool, cookie).catch(error => error);
      expect(error).toBeInstanceOf(PracticeAccessError);
      const expected = { status: scenario === "stranger" ? 404 : 401, body: { code: scenario === "stranger" ? "NOT_FOUND" : "UNAUTHENTICATED" } };
      expect(dispatch(error)).toEqual(expected);
      // Next invokes the same ownership-checked application, not a canned denial.
      const application = endpoint.service === "proof" ? new ProofApplication(pool, routeApplication.session)
        : endpoint.service === "purchaseOrders" ? new PurchaseOrderApplication(pool, routeApplication.session)
        : endpoint.service === "supplierDocuments" ? new SupplierDocumentApplication(pool, routeApplication.session)
        : endpoint.service === "supplierMatches" ? new SupplierMatchApplication(pool, routeApplication.session)
        : endpoint.service === "thingsToCheck" ? new ThingsToCheckApplication(pool, routeApplication.session)
        : endpoint.service === "readiness" ? new ReadinessApplication(pool, routeApplication.session)
        : new InboxRelevanceApplication(pool, routeApplication.session);
      routeApplication.current = { [endpoint.service]: application };
      const route = await import(fileURLToPath(new URL(`apps/web/app/api/jobs/[id]/${endpoint.path}/route.ts`, root)));
      const response = await route[endpoint.verb ?? "POST"](new Request("https://synthetic.invalid", { method: endpoint.verb ?? "POST", ...(endpoint.verb ? {} : { body: "{}" }) }), { params: Promise.resolve({ id: replayJob, action: endpoint.action, decisionId: scopeId }) });
      expect({ status: response.status, body: await response.json() }).toEqual(expected);
      if (scenario === "missing") { expect(query).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled(); }
      for(const [sql] of query.mock.calls)expect(sql).toMatch(/authenticate_practice_session|^(BEGIN|COMMIT|ROLLBACK|SELECT app\.bind_request\(\$1, \$2, \$3\)|SELECT app\.current_actor\(\) actor, app\.current_tenant\(\) tenant)$|set_config|practice_session_digest/);
      if(scenario==="stranger"){
        const calls=query.mock.calls as [string,unknown[]?][];
        const bind=calls.findIndex(([sql])=>sql==="SELECT app.bind_request($1, $2, $3)");
        expect(bind).toBeGreaterThan(0);
        expect(calls[bind]?.[1]).toEqual(["practice",createHash("sha256").update(routeApplication.session!).digest("hex"),"11111111-1111-4111-8111-111111111111"]);
        expect(calls[bind-1]?.[0]).toBe("BEGIN");
        expect(calls[bind+1]?.[0]).toBe("SELECT app.current_actor() actor, app.current_tenant() tenant");
        expect(calls.slice(bind+2).find(([sql])=>sql==="COMMIT"||sql==="ROLLBACK")?.[0]).toBe("COMMIT");
      }
    }
  });
});

import { SupplierDocumentApplication } from "./supplier-document.application.js";
import { SupplierMatchApplication } from "./supplier-match.application.js";
import { ThingsToCheckApplication } from "./things-to-check.application.js";
import { InboxRelevanceApplication } from "./inbox-relevance.application.js";

it.each(watchdogEndpoints.filter(endpoint => !endpoint.verb))(
  "round 12: $path $method preserves typed idempotency/live refusals through both transports", async endpoint => {
    await withModuleDispatch(async dispatch => {
      for (const code of ["IDEMPOTENCY_CONFLICT", "JOB_NOT_LIVE", "JOB_NOT_FOUND"] as const) {
        // Derive the idempotency refusal from the real claim routine, as in round 10.
        const error = code === "IDEMPOTENCY_CONFLICT" ? await claimCommandIdentity({ $client: { query: async (sql: string) => ({ rows: sql.startsWith("SELECT job_id,command_type,request_hash") ? [{ job_id: replayJob, command_type: "readiness.record", request_hash: "b".repeat(64) }] : [] }) } } as unknown as TenantTransaction,
          { tenantId: "11111111-1111-4111-8111-111111111111", commandId: replayCommand, jobId: replayJob, kind: "readiness.record", requestHash: "a".repeat(64) }).catch(error => error)
          : new WatchdogError(code);
        expect(error).toBeInstanceOf(WatchdogError);
        const expected = { status: code === "JOB_NOT_FOUND" ? 404 : 409, body: { code } };
        expect(dispatch(error)).toEqual(expected);
        const refusal = vi.fn().mockRejectedValue(error);
        routeApplication.current = { [endpoint.service]: { [endpoint.method]: refusal } };
        const route = await import(fileURLToPath(new URL(`apps/web/app/api/jobs/[id]/${endpoint.path}/route.ts`, root)));
        const response = await route.POST(new Request("https://synthetic.invalid", { method: "POST", body: "{}" }), { params: Promise.resolve({ id: replayJob, action: endpoint.action, decisionId: scopeId }) });
        expect(refusal).toHaveBeenCalledOnce();
        expect({ status: response.status, body: await response.json() }).toEqual(expected);
      }
    });
  },
);

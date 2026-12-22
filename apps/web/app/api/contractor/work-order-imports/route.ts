import "server-only";
import { NextResponse } from "next/server";
import { workOrderHttpFailure } from "@jobguard/api/workspace";
import { workspaceApplication } from "../../../lib/workspace-server";
import { isTrustedBrowserOrigin } from "../origin";
const headers = { "cache-control": "no-store" };
function failure(error: unknown) { const { status, body } = workOrderHttpFailure(error); return NextResponse.json(body, { status, headers }); }
/** `?q=&page=` as a register query, each at most once; anything else in it is refused by the query's schema. No query string: undefined, the latest orders. */
function registerQuery(request: Request): Record<string, unknown> | undefined {
  const params = new URL(request.url).searchParams;
  if (params.size === 0) return undefined;
  return Object.fromEntries([...new Set(params.keys())].map(key => {
    const values = params.getAll(key), value = values.length === 1 ? values[0]! : values;
    return [key, key === "page" && typeof value === "string" && /^[1-9][0-9]{0,6}$/u.test(value) ? Number(value) : value];
  }));
}
/** Office register: import batches, orders and the selectable generated files. `?q=&page=` searches and pages the orders (DB-E15). */
export async function GET(request: Request) {
  try { return NextResponse.json(await (await workspaceApplication()).workOrders.overview(registerQuery(request)), { headers }); } catch (error) { return failure(error); }
}
/** Imports a generated synthetic file (work-order-import.v1). Arbitrary uploads are refused in synthetic_demo (Q8). */
export async function POST(request: Request) {
  if (!isTrustedBrowserOrigin(request)) return NextResponse.json({ version: "work-order-error.v1", code: "NOT_FOUND", recoverable: false }, { status: 404, headers });
  try {
    const body: unknown = await request.json().catch(() => undefined);
    return NextResponse.json(await (await workspaceApplication()).workOrders.importGenerated(body), { headers });
  } catch (error) { return failure(error); }
}

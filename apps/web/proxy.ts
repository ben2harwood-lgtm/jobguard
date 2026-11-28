import { NextResponse, type NextRequest } from "next/server";
const refused = (code: string, status: number) => NextResponse.json({ code }, { status, headers: { "Cache-Control": "no-store" } });
/** Customer cookies never authorize any builder API, even alongside a legacy practice cookie. */
export function proxy(request: NextRequest) {
  if (request.cookies.has("jobguard_customer") && !/^\/api\/customer-portal\/(?:issue|revoke|signin|signout|read|messages|quote|quote-accept|stages|stage-acknowledge|variations\/read|variation-approvals|extra-approvals|practice-pay-now)$/u.test(request.nextUrl.pathname)) {
    return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (process.env.JOBGUARD_LOCAL_V2 === "1") return localV2PracticeGate(request).then(denied => denied ?? NextResponse.next());
  return NextResponse.next();
}
/**
 * V2-PAIR-1, local V2 stack only: every /api request with a practice cookie, whichever route it reaches (including
 * those Next forwards to the API), needs the configured origin to save and the exact browser pairing for a linked
 * session. Sign-in and sign-out under /api/auth check their own credentials. The gate lives in the API package's
 * built module and is loaded only here, at run time.
 */
// Built at run time so no bundler or file tracer pulls the API package into the proxy: the Cloudflare build bundles
// the proxy for Workers, which can't carry it, and never runs this branch.
const localV2GateModule = ["@jobguard", "api", "identity"];
async function localV2PracticeGate(request: NextRequest) {
  if (!request.cookies.has("jg_session") || request.nextUrl.pathname.startsWith("/api/auth/")) return null;
  // Exactly the configured origin, as the API guard checks it: no development loopback fallback on V2.
  const origin = process.env.AUTH_ALLOWED_ORIGIN;
  if (request.method !== "GET" && request.method !== "HEAD" && (!origin || request.headers.get("origin") !== origin)) return refused("ORIGIN_FORBIDDEN", 403);
  const gate: { linkedPracticeRequestRefusal: (cookie: string | undefined, env: Record<string, string | undefined>) => Promise<string | null> } =
    await import(/* turbopackIgnore: true */ /* webpackIgnore: true */ localV2GateModule.join("/"));
  const code = await gate.linkedPracticeRequestRefusal(request.headers.get("cookie") ?? undefined, process.env);
  return code ? refused(code, 401) : null;
}
export const config = { matcher: "/api/:path*" };

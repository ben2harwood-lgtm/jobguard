import { NextResponse, type NextRequest } from "next/server";
const refused = (code: string, status: number) => NextResponse.json({ code }, { status, headers: { "Cache-Control": "no-store" } });
/** Customer cookies never authorize any builder API, even alongside a legacy practice cookie.
 * V2-G3: the handover receipt is authorized by its link token in the body, not by any cookie,
 * so a recipient who also holds a portal cookie can still acknowledge it. Exact path only. */
export function proxy(request: NextRequest) {
  // V2-E2: the no-sign-in reply link's one write is authorized by its token alone and reads no cookie, so a
  // customer or builder cookie left in the browser must not block it. Its route still checks the exact configured
  // origin and the token.
  if (request.method === "POST" && request.nextUrl.pathname === "/api/v2/replies") return NextResponse.next();
  if (request.cookies.has("jobguard_customer") && request.nextUrl.pathname !== "/api/v2/handover" && !/^\/api\/customer-portal\/(?:issue|revoke|signin|signout|read|messages|quote|quote-accept|stages|stage-acknowledge|variations\/read|variation-approvals|extra-approvals|practice-pay-now|friday)$/u.test(request.nextUrl.pathname)) {
    return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (process.env.JOBGUARD_LOCAL_V2 === "1") return localV2PracticeGate(request).then(denied => denied ?? NextResponse.next());
  return NextResponse.next();
}
/**
 * V2-PAIR-1, local V2 stack only: every /api request with a practice cookie, whichever route it reaches (including
 * those Next forwards to the API), needs the configured origin to save and the exact browser pairing for a linked
 * session. Sign-in and sign-out under /api/auth check their own credentials. The V2 launcher preloads the API's gate
 * into the web process (tools/v2/practice-gate.mjs), so the proxy imports nothing from the API package: the Cloudflare
 * build bundles the proxy for Workers, which can't carry it, and never runs this branch. No gate means no request.
 */
type PracticeGate = (cookie: string | undefined, env: Record<string, string | undefined>) => Promise<string | null>;
async function localV2PracticeGate(request: NextRequest) {
  if (!request.cookies.has("jg_session") || request.nextUrl.pathname.startsWith("/api/auth/")) return null;
  // Exactly the configured origin, as the API guard checks it: no development loopback fallback on V2.
  const origin = process.env.AUTH_ALLOWED_ORIGIN;
  if (request.method !== "GET" && request.method !== "HEAD" && (!origin || request.headers.get("origin") !== origin)) return refused("ORIGIN_FORBIDDEN", 403);
  const gate = (globalThis as Record<symbol, unknown>)[Symbol.for("jobguard.v2.practiceGate")];
  if (typeof gate !== "function") return refused("PRACTICE_GATE_UNAVAILABLE", 503);
  const code = await (gate as PracticeGate)(request.headers.get("cookie") ?? undefined, process.env);
  return code ? refused(code, 401) : null;
}
export const config = { matcher: "/api/:path*" };

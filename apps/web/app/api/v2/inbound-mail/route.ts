import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { V2InboundMailApplication } from "@jobguard/api/workspace";
import { enforcePracticePair } from "../../../lib/linked-practice-entry";
import { syntheticPool, practiceFailure } from "../../../lib/synthetic-server";
import { routeErrorCode } from "../../../lib/route-error-code";

const headers = { "Cache-Control": "no-store" };
async function application() {
  if(process.env.JOBGUARD_LOCAL_V2!=="1" || process.env.JOBGUARD_ENV!=="synthetic_demo")throw Object.assign(new Error("V2_ONLY"),{code:"V2_ONLY"});
  const sessionId = (await cookies()).get("jg_session")?.value;
  const pool = syntheticPool();
  await enforcePracticePair(pool,sessionId);
  return new V2InboundMailApplication(pool,sessionId);
}
function failure(error: unknown) {
  const denied = practiceFailure(error); if (denied) return denied;
  const code = routeErrorCode(error,"INVALID_COMMAND");
  return NextResponse.json({ code }, { status: code === "NOT_FOUND" || code === "V2_ONLY" ? 404 :
    ["STALE_INBOUND","IDEMPOTENCY_CONFLICT","ITEM_CLOSED"].includes(code) ? 409 : 400, headers });
}
export async function GET(request?: Request) {
  try {
    // The pilot gate (V2_ONLY) is checked before the request is read, so the pilot refuses every read the same way.
    const app = await application();
    const query = new URL(request?.url ?? "http://localhost/").searchParams, item = query.get("file"), document = query.get("document");
    if (item === null && document === null) return NextResponse.json(await app.view(), { headers });
    // K6B: a kept forwarded file, decrypted for its own firm only. Always a download, never rendered here. By item from
    // the mail tray; by supplier document from that document's own editor (outside review V7).
    const file = item !== null ? await app.download(item) : await app.downloadDocument(document);
    const ascii = file.name.replace(/[^\x20-\x7e]|["\\]/gu, "_");
    return new NextResponse(new Uint8Array(file.bytes), { headers: { ...headers, "Content-Type": file.mediaType,
      "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/gu, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'" } });
  } catch (error) { return failure(error); }
}
export async function POST(request: Request) {
  try {
    // The practice catcher accepts same-origin authenticated local requests only.
    if (!process.env.AUTH_ALLOWED_ORIGIN || request.headers.get("origin") !== process.env.AUTH_ALLOWED_ORIGIN) return NextResponse.json({ code:"ORIGIN_FORBIDDEN" },{status:403,headers});
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || !("action" in body) || !("command" in body)) throw new Error("INVALID_COMMAND");
    const app = await application();
    const result = body.action === "address" ? await app.address(body.command) : body.action === "receive" ? await app.receive(body.command) :
      body.action === "item" ? await app.command(body.command) : (() => { throw new Error("INVALID_COMMAND"); })();
    return NextResponse.json(result,{headers});
  } catch(error) { return failure(error); }
}

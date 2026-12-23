import { NextResponse } from "next/server";
import { handoverLinkFailure, handoverLinkHeaders, handoverLinkMode, handoverLinkOrigin, linkHandover } from "../../../../lib/v2-handover-link-server";

// HO-PHOTOS: one photo of the customer's handover version, by link. The token travels in the body, never
// the path, so it stays out of logs; the reply is the stored image, never cached or indexed.
export async function POST(request: Request) {
  if (!handoverLinkMode()) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: handoverLinkHeaders });
  if (!handoverLinkOrigin(request)) return NextResponse.json({ code: "ORIGIN_REFUSED" }, { status: 403, headers: handoverLinkHeaders });
  const body: unknown = await request.json().catch(() => null);
  try {
    const photo = await linkHandover().photo(body);
    return new NextResponse(new Uint8Array(photo.bytes), { headers: { ...handoverLinkHeaders, "Content-Type": photo.contentType,
      "Content-Disposition": "inline", "Content-Security-Policy": "default-src 'none'; sandbox" } });
  } catch (error) { return handoverLinkFailure(error); }
}

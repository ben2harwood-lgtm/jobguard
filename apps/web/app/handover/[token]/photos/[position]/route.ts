import { handoverLinkFailure, handoverLinkHeaders, handoverLinkMode, linkHandover } from "../../../../lib/v2-handover-link-server";

// Same bearer link as the page. A photo has no separate public URL or builder session.
export async function GET(_request: Request, { params }: { params: Promise<{ token: string; position: string }> }) {
  if (!handoverLinkMode()) return Response.json({ code: "NOT_FOUND" }, { status: 404, headers: handoverLinkHeaders });
  try {
    const photo = await linkHandover().photo(await params);
    return new Response(new Uint8Array(photo.bytes), { headers: {
      ...handoverLinkHeaders, "Content-Type": photo.contentType, "Cross-Origin-Resource-Policy": "same-origin",
    } });
  } catch (error) { return handoverLinkFailure(error); }
}

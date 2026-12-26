"use client";
import { useEffect, useState } from "react";
import type { HandoverLinkView } from "@jobguard/api/workspace";
import { DesignedPack } from "./designed";
import { Card, Head, Note } from "../../(designed)/designed-ui";
import type { HandoverPhotoRef } from "../../ui/v2-handover-label";
import { CustomerPack, acknowledgedLine, linkProblem, linkRefused, newerReadOnly, packIntro, photoLoading, photoProblem } from "../../ui/v2-handover-release-label";
import { usePilotMode } from "../../ui/pilot-mode";

/** HO-PHOTOS: one photo the builder chose, fetched with the token in the body (never in an image URL) and shown from memory. */
export function LinkPhoto({ token, photo, line }: { token: string; photo: HandoverPhotoRef; line: string }) {
  const [state, setState] = useState<{ url: string } | "loading" | "problem">("loading");
  useEffect(() => {
    let url: string | null = null, live = true;
    void (async () => {
      try {
        const response = await fetch("/api/v2/handover/photo", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: "v2-handover-photo.v1", token, photoId: photo.id }) });
        const type = response.headers.get("content-type") ?? "";
        if (!response.ok || !/^image\/(png|jpeg|webp)$/.test(type)) throw new Error("photo");
        const blob = await response.blob();
        if (!live) return;
        url = URL.createObjectURL(blob); setState({ url });
      } catch { if (live) setState("problem"); }
    })();
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [token, photo.id]);
  if (state === "loading") return <p role="status" data-testid="handover-photo-loading">{photoLoading}</p>;
  if (state === "problem") return <p role="alert" data-testid="handover-photo-problem">{photoProblem}</p>;
  return <img src={state.url} alt={line} data-testid="handover-photo" style={{ display: "block", width: "100%", height: "auto", borderRadius: 8 }}/>;
}

export function CustomerPackView({ token, view, failure, designed = false, practice = true }: { token: string; view: HandoverLinkView | null; failure: "refused" | "problem" | null; designed?: boolean; practice?: boolean }) {
  const [acknowledgedAt, setAcknowledgedAt] = useState(view?.acknowledgedAt ?? null);
  const [error, setError] = useState<"refused" | "problem" | null>(null);
  const [busy, setBusy] = useState(false);
  const pilot = usePilotMode();

  async function acknowledge() {
    setBusy(true); setError(null);
    try {
      const response = await fetch("/api/v2/handover", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "v2-handover-acknowledge.v1", token }) });
      const body = await response.json().catch(() => ({})) as { code?: string; acknowledgedAt?: string };
      if (!response.ok || !body.acknowledgedAt) { setError(body.code === "HANDOVER_LINK_REFUSED" ? "refused" : "problem"); return; }
      setAcknowledgedAt(body.acknowledgedAt);
    } catch { setError("problem"); }
    finally { setBusy(false); }
  }

  const refused = failure === "refused" || error === "refused";
  if (designed) return <DesignedPack practice={practice} view={view} failure={failure} refused={refused} acknowledgedAt={acknowledgedAt}
    error={error} busy={busy} acknowledge={() => void acknowledge()}/>;
  return <div className="jgd"><div className="rr-app rr-is-inner" data-persona="link">
    <main className="content" id="main" data-testid="handover-pack-page"><div style={{ maxWidth: 720, margin: "0 auto", padding: "16px 16px 32px", overflowWrap: "anywhere" }}>
      <Head kicker="HANDOVER · BY LINK" title="Your handover pack" text={packIntro(pilot)}/>
      {refused ? <div role="alert"><Note tone="warning"><strong>{linkRefused}</strong></Note></div>
        : failure === "problem" || !view ? <div role="alert"><Note tone="warning"><strong>{linkProblem}</strong></Note></div>
        : <div className="form">
          <CustomerPack firmName={view.firmName} version={view.version} content={view.content} newer={view.newerAvailable}
            photo={(ref, line) => <LinkPhoto token={token} photo={ref} line={line}/>}/>
          <Card title="Receipt"><div className="card-body form">
            {acknowledgedAt ? <p role="status">{acknowledgedLine(acknowledgedAt)}</p>
              : view.newerAvailable ? <p role="status">{newerReadOnly}</p>
              : <button type="button" className="btn primary" disabled={busy} onClick={() => void acknowledge()}>Acknowledge receipt</button>}
            {error === "problem" && <p role="alert">{linkProblem}</p>}
          </div></Card>
        </div>}
    </div></main>
  </div></div>;
}

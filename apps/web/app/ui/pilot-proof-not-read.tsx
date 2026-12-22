"use client";
import { useEffect, useState } from "react";

/** PILOT-PROOF: words shown with a finished Final Check when the job's proof is a file the builder added themselves. */
export const PILOT_PROOF_NOT_READ = "The proof photo you added was not read by the Final Check. It only shows that the stage was reached.";

/** The Final Check doesn't read a photo the builder added, so it never says it found nothing in it. */
export function PilotProofNotRead({ jobId }: { jobId: string }) {
  const [added, setAdded] = useState(false);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const response = await fetch(`/api/jobs/${jobId}/proof`, { cache: "no-store" });
        if (!response.ok) return;
        const view = await response.json() as { pilotProof?: boolean; upload?: { addedByBuilder?: boolean } | null };
        if (live) setAdded(view.pilotProof === true && view.upload?.addedByBuilder === true);
      } catch { /* the note is extra information; without it the check result still stands */ }
    })();
    return () => { live = false; };
  }, [jobId]);
  return added ? <p className="note" data-testid="pilot-proof-not-read">{PILOT_PROOF_NOT_READ}</p> : null;
}

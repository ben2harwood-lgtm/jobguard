"use client";

// CW-22 guided first job: one line of help and one button at the bottom of each step's real screen, with Skip.
// "Step N of 5" appears under the step once it is done. No time total, no progress bar.
import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { GUIDE_EVENT, GUIDE_STEPS, GUIDE_STEP_COUNT, NO_GUIDE, SAMPLE_NOTE, onStepPage, readGuide, stepPath, writeGuide, type Guide } from "./guide-state";

const tap = { minHeight: 48 } as const;

/** Whether the step's own work is saved, read from the server. Step 1 is done once its job is marked. */
export async function stepDone(step: number, jobId: string | null, signal?: AbortSignal): Promise<boolean> {
  if (!jobId) return false;
  const read = async (path: string) => {
    const response = await fetch(path, { cache: "no-store", signal: signal ?? null });
    return response.ok ? response.json() as Promise<unknown> : null;
  };
  try {
    if (step === 1) return true;
    if (step === 2) {
      const capture = await read(`/api/jobs/${jobId}/proposal`) as { status?: string } | null;
      return !!capture?.status && capture.status !== "draft";
    }
    if (step === 3) {
      const delivery = await read(`/api/jobs/${jobId}/quotes/delivery`) as { status?: string } | null;
      return delivery?.status === "previewed";
    }
    if (step === 4) {
      const extras = await read(`/api/jobs/${jobId}/variations`) as { variations?: unknown[] } | null;
      return (extras?.variations?.length ?? 0) > 0;
    }
    return true;
  } catch { return false; }
}

export function GuideBar({ tenantId }: { tenantId: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const [guide, setGuide] = useState<Guide>(NO_GUIDE);
  const [done, setDone] = useState(false);
  useEffect(() => {
    const load = () => setGuide(readGuide(tenantId));
    load();
    window.addEventListener(GUIDE_EVENT, load);
    return () => window.removeEventListener(GUIDE_EVENT, load);
  }, [tenantId]);
  // The draft's own "Check and edit my draft" goes straight to step 2's screen: the guide follows.
  useEffect(() => {
    if (guide.active && guide.step === 1 && guide.jobId && onStepPage(2, guide.jobId, pathname ?? "")) writeGuide(tenantId, { ...guide, step: 2 });
  }, [guide, pathname, tenantId]);
  const shown = guide.active && onStepPage(guide.step, guide.jobId, pathname ?? "");
  useEffect(() => {
    setDone(false);
    if (!shown) return;
    const controller = new AbortController();
    let finished = false;
    const check = () => void stepDone(guide.step, guide.jobId, controller.signal).then(value => {
      if (!controller.signal.aborted && value) { finished = true; setDone(true); }
    });
    check();
    const timer = window.setInterval(() => { if (!finished) check(); }, 3000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [shown, guide.step, guide.jobId]);
  if (!shown) return null;
  const step = GUIDE_STEPS[guide.step - 1]!;
  const last = guide.step === GUIDE_STEP_COUNT;
  const next = () => {
    if (last) { writeGuide(tenantId, { ...guide, active: false }); router.push("/today"); return; }
    const following = { ...guide, step: guide.step + 1 };
    writeGuide(tenantId, following);
    router.push(stepPath(following.step, following.jobId));
  };
  const skip = () => { writeGuide(tenantId, { ...guide, active: false }); router.push("/today"); };
  const play = () => {
    try { window.speechSynthesis?.cancel(); window.speechSynthesis?.speak(new SpeechSynthesisUtterance(SAMPLE_NOTE)); } catch { /* No speech here: the note is on screen. */ }
  };
  // Step 1's button plays the sample until the draft is made; every later button moves on.
  const button = guide.step === 1 && !done
    ? { label: "Play the sample note", act: play }
    : { label: last ? "Finish" : `Next: ${GUIDE_STEPS[guide.step]!.title.toLowerCase()}`, act: next };
  return <>
    <div aria-hidden="true" style={{ height: 190 }}/>
    <aside className="card card-body" data-testid="guide-bar" aria-label="Practice job guide"
      style={{ position: "fixed", left: 8, right: 8, bottom: 8, zIndex: 40, maxWidth: 640, margin: "0 auto", boxShadow: "0 8px 30px rgba(0,0,0,0.18)" }}>
      <p className="kicker" style={{ margin: 0 }}>Practice job · {step.title}</p>
      <p style={{ margin: "6px 0 10px", fontSize: 16 }} data-testid="guide-help">{step.help}</p>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button type="button" className="btn primary" style={{ ...tap, flex: 1 }} data-testid="guide-next" onClick={button.act}>{button.label}</button>
        <button type="button" className="btn ghost" style={tap} data-testid="guide-skip" onClick={skip}>Skip</button>
      </div>
      {done && <p className="helper" style={{ margin: "6px 0 0" }} data-testid="guide-progress">Step {guide.step} of {GUIDE_STEP_COUNT}</p>}
    </aside>
  </>;
}

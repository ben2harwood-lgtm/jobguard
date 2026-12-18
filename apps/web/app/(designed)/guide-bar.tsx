"use client";

// CW-22 guided first job: one line of help and one button at the bottom of each step's real screen, with Skip.
// "Step N of 5" appears under the step once it is done. No time total, no progress bar.
import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { GUIDE_EVENT, GUIDE_STEPS, GUIDE_STEP_COUNT, NO_GUIDE, SAMPLE_NOTE, followedStep, onStepPage, readGuide, stepDone, stepPath, writeGuide, type Guide } from "./guide-state";

const tap = { minHeight: 48 } as const;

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
  // The screen's own buttons lead to the next step's page: the draft's "Check and edit my draft" to step 2, and
  // confirming the list to the job's Work page (step 3). The guide follows once the step's work is saved, read from
  // the server, so leaving a step half done never moves it on.
  useEffect(() => {
    const next = followedStep(guide, pathname ?? "");
    if (next === null) return;
    const controller = new AbortController();
    void stepDone(guide, controller.signal).then(value => {
      if (value && !controller.signal.aborted) writeGuide(tenantId, { ...guide, step: next });
    });
    return () => controller.abort();
  }, [guide, pathname, tenantId]);
  const shown = guide.active && onStepPage(guide.step, guide.jobId, pathname ?? "");
  useEffect(() => {
    setDone(false);
    if (!shown) return;
    const controller = new AbortController();
    let finished = false;
    const check = () => void stepDone(guide, controller.signal).then(value => {
      if (!controller.signal.aborted && value) { finished = true; setDone(true); }
    });
    check();
    const timer = window.setInterval(() => { if (!finished) check(); }, 3000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [shown, guide]);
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
  // Step 1's button plays the sample until the draft is made. Steps 2 to 4 move on once their work is saved, so the
  // next step's screen always has what it needs; Skip is there for leaving early. The last step's button finishes.
  const button = guide.step === 1 && !done
    ? { label: "Play the sample note", act: play }
    : { label: last ? "Finish" : `Next: ${GUIDE_STEPS[guide.step]!.title.toLowerCase()}`, act: next };
  return <>
    <div aria-hidden="true" style={{ height: 190 }}/>
    {/* On a phone the app's bottom bar is fixed at the foot of the screen (design.css, 760px), so the guide sits above it. */}
    <style>{"@media(max-width:760px){[data-testid=guide-bar]{bottom:calc(76px + env(safe-area-inset-bottom))!important}}"}</style>
    <aside className="card card-body" data-testid="guide-bar" aria-label="Practice job guide"
      style={{ position: "fixed", left: 8, right: 8, bottom: 8, zIndex: 40, maxWidth: 640, margin: "0 auto", boxShadow: "0 8px 30px rgba(0,0,0,0.18)" }}>
      <p className="kicker" style={{ margin: 0 }}>Practice job · {step.title}</p>
      <p style={{ margin: "6px 0 10px", fontSize: 16 }} data-testid="guide-help">{step.help}</p>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button type="button" className="btn primary" style={{ ...tap, flex: 1 }} data-testid="guide-next" disabled={guide.step > 1 && !last && !done} onClick={button.act}>{button.label}</button>
        <button type="button" className="btn ghost" style={tap} data-testid="guide-skip" onClick={skip}>Skip</button>
      </div>
      {done && <p className="helper" style={{ margin: "6px 0 0" }} data-testid="guide-progress">Step {guide.step} of {GUIDE_STEP_COUNT}</p>}
    </aside>
  </>;
}

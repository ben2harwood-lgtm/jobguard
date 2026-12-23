"use client";

// CW-22 guided first job: one line of help and one button at the bottom of each step's real screen, with Skip.
// "Step N of 5" appears under the step once it is done. No time total, no progress bar.
import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { GUIDE_EVENT, GUIDE_STEPS, GUIDE_STEP_COUNT, NO_GUIDE, SAMPLE_NOTE, deadlineSignal, followedStep, onStepPage, readGuide, stepPath, stepStatus, writeGuide, type Guide, type GuideScope, type StepStatus } from "./guide-state";

const tap = { minHeight: 48 } as const;
/** How often the step's server read repeats while the step is open, and how long one read may take. */
const CHECK_EVERY_MS = 3_000, CHECK_TIMEOUT_MS = 10_000;

export function GuideBar({ scope }: { scope: GuideScope | null }) {
  const router = useRouter();
  const pathname = usePathname();
  const [guide, setGuide] = useState<Guide>(NO_GUIDE);
  const [check, setCheck] = useState<StepStatus | "checking">("checking");
  const [attempt, setAttempt] = useState(0);
  const done = check === "done";
  useEffect(() => {
    const load = () => setGuide(readGuide(scope));
    load();
    window.addEventListener(GUIDE_EVENT, load);
    return () => window.removeEventListener(GUIDE_EVENT, load);
  }, [scope]);
  // The screen's own buttons lead to the next step's page: the draft's "Check and edit my draft" to step 2, and
  // confirming the list to the job's Work page (step 3). The guide follows once the step's work is saved, read from
  // the server, so leaving a step half done never moves it on. Until then the bar stays up on the new page, so a
  // slow or failed read shows Try again instead of the guide vanishing.
  const following = followedStep(guide, pathname ?? "");
  const shown = following !== null || (guide.active && onStepPage(guide.step, guide.jobId, pathname ?? ""));
  // Reads the step's state from the server while the bar is up: one read at a time, each with a time limit, the next
  // one started only after the last has answered. A failed read says so, with Try again; the reads carry on.
  useEffect(() => {
    setCheck("checking");
    if (!shown) return;
    let live = true, timer: number | undefined;
    const controller = new AbortController();
    const run = async () => {
      const deadline = deadlineSignal(controller.signal, CHECK_TIMEOUT_MS);
      const status = await stepStatus(guide, deadline.signal).finally(deadline.clear);
      if (!live) return;
      if (status === "done" && following !== null) { writeGuide(scope, { ...guide, step: following }); return; }
      setCheck(status);
      if (status !== "done") timer = window.setTimeout(() => void run(), CHECK_EVERY_MS);
    };
    void run();
    return () => { live = false; controller.abort(); window.clearTimeout(timer); };
  }, [shown, guide, attempt, following, scope]);
  if (!shown) return null;
  const step = GUIDE_STEPS[guide.step - 1]!;
  const last = guide.step === GUIDE_STEP_COUNT;
  const next = () => {
    if (last) { writeGuide(scope, { ...guide, active: false }); router.push("/today"); return; }
    const following = { ...guide, step: guide.step + 1 };
    writeGuide(scope, following);
    router.push(stepPath(following.step, following.jobId));
  };
  const skip = () => { writeGuide(scope, { ...guide, active: false }); router.push("/today"); };
  const play = () => {
    try { window.speechSynthesis?.cancel(); window.speechSynthesis?.speak(new SpeechSynthesisUtterance(SAMPLE_NOTE)); } catch { /* No speech here: the note is on screen. */ }
  };
  // Step 1's button plays the sample until the draft is made. Steps 2 to 4 move on once their work is saved, so the
  // next step's screen always has what it needs; Skip is there for leaving early. The last step's button finishes.
  // Arrived at the next step's page before this step's work is saved: the way back is the one button.
  const back = following !== null ? { label: `Back to ${step.title.toLowerCase()}`, act: () => router.push(stepPath(guide.step, guide.jobId)) } : null;
  const button = back ?? (guide.step === 1 && !done
    ? { label: "Play the sample note", act: play }
    : { label: last ? "Finish" : `Next: ${GUIDE_STEPS[guide.step]!.title.toLowerCase()}`, act: next });
  const help = following === null ? step.help
    : check === "waiting" ? "This step isn't finished yet. Go back to finish it, or tap Skip."
    : "Checking this step is saved…";
  return <>
    <div aria-hidden="true" style={{ height: 190 }}/>
    {/* On a phone the app's bottom bar is fixed at the foot of the screen (design.css, 760px), so the guide sits above it. */}
    <style>{"@media(max-width:760px){[data-testid=guide-bar]{bottom:calc(76px + env(safe-area-inset-bottom))!important}}"}</style>
    <aside className="card card-body" data-testid="guide-bar" aria-label="Practice job guide"
      style={{ position: "fixed", left: 8, right: 8, bottom: 8, zIndex: 40, maxWidth: 640, margin: "0 auto", boxShadow: "0 8px 30px rgba(0,0,0,0.18)" }}>
      <p className="kicker" style={{ margin: 0 }}>Practice job · {step.title}</p>
      <p style={{ margin: "6px 0 10px", fontSize: 16 }} data-testid="guide-help">{help}</p>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button type="button" className="btn primary" style={{ ...tap, flex: 1 }} data-testid="guide-next" disabled={!back && guide.step > 1 && !last && !done} onClick={button.act}>{button.label}</button>
        <button type="button" className="btn ghost" style={tap} data-testid="guide-skip" onClick={skip}>Skip</button>
      </div>
      {check === "failed" && <p role="alert" style={{ margin: "6px 0 0", display: "flex", gap: 8, alignItems: "center" }} data-testid="guide-check-failed">
        We couldn't check this step just now.
        <button type="button" className="btn small" style={tap} data-testid="guide-check-retry" onClick={() => setAttempt(value => value + 1)}>Try again</button>
      </p>}
      {done && !back && <p className="helper" style={{ margin: "6px 0 0" }} data-testid="guide-progress">Step {guide.step} of {GUIDE_STEP_COUNT}</p>}
    </aside>
  </>;
}

import { JOB_SAVED_EVENT } from "./job-page-fetch";

// Background refresh for panels that show work finished elsewhere (readings, findings). They used to poll every 1.5 s
// each, which on a slow connection queued the job page's other reads (Final Check showed "unavailable").
export const PAGE_REFRESH_MS = 5000;

/** Refreshes every 5 s while the page is visible, one read at a time, and at once after this job's saves or on focus.
 * Returns the stop function for the effect's cleanup. */
export function startPageRefresh(jobId: string, refresh: () => unknown, { immediate = false } = {}) {
  let inFlight = false, queued = false, stopped = false;
  const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
  const tick = () => {
    if (stopped || hidden()) return;
    if (inFlight) { queued = true; return; }
    inFlight = true;
    queued = false;
    Promise.resolve().then(() => stopped ? undefined : refresh()).catch(() => undefined).finally(() => {
      inFlight = false;
      if (queued) tick();
    });
  };
  const saved = (event: Event) => { if ((event as CustomEvent<{ jobId?: string }>).detail?.jobId === jobId) tick(); };
  const timer = setInterval(tick, PAGE_REFRESH_MS);
  window.addEventListener(JOB_SAVED_EVENT, saved);
  window.addEventListener("focus", tick);
  document.addEventListener("visibilitychange", tick);
  if (immediate) tick();
  return () => {
    stopped = true; clearInterval(timer);
    window.removeEventListener(JOB_SAVED_EVENT, saved);
    window.removeEventListener("focus", tick);
    document.removeEventListener("visibilitychange", tick);
  };
}

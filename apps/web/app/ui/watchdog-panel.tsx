"use client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { jobWorkspaceResponseV1 } from "@jobguard/api/workspace-contracts";
import { watchdogActive, watchdogUnavailableCopy } from "@jobguard/core";
import { JOB_SAVED_EVENT } from "./job-page-fetch";

const WatchdogStatus = createContext<string | null>(null);
export const WATCHDOG_STATUS_POLL_MS = 15000, WATCHDOG_STATUS_RETRY_MS = 2000;

/** A shared authoritative read also notices changes made in another client. */
export function WatchdogStatusProvider({ jobId, initialStatus, children }: { jobId: string; initialStatus: string; children: ReactNode }) {
  const [status, setStatus] = useState<string | null>(initialStatus);
  useEffect(() => { setStatus(initialStatus); }, [initialStatus]);
  useEffect(() => {
    const controller = new AbortController(); let reading = false, again = false, retried = false, retry: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      // #1751 review: a save or stage change during a read gets one more read after it, so a read that began before the
      // save committed can't leave the old status showing until the next 15 s poll.
      if (reading) { again = true; return; } reading = true;
      clearTimeout(retry); retry = undefined;
      try {
        const response = await fetch(`/api/jobs/${jobId}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("Job status unavailable");
        const snapshot = jobWorkspaceResponseV1.parse(await response.json());
        if (!controller.signal.aborted) { setStatus(snapshot.job.status); retried = false; }
      } catch {
        // A failed read disables the panels, so try once more soon rather than waiting for the next poll. Only once per
        // run of failures (a lasting failure falls back to the 15 s poll), and not while the page is hidden.
        if (!controller.signal.aborted) {
          setStatus(null);
          if (!retried) { retried = true; retry = setTimeout(() => { if (document.visibilityState !== "hidden") void load(); }, WATCHDOG_STATUS_RETRY_MS); }
        }
      }
      finally { reading = false; if (again && !controller.signal.aborted) { again = false; void load(); } }
    };
    // Work page reads: this shared read used to repeat every 1.5 s for as long as the page was open, hidden or not
    // (40 reads a minute per open job). It now repeats every 15 s while the page can be seen, and reads at once when
    // the page comes back into view, gains focus, or a panel on it saves or changes the job's stage.
    const visible = () => document.visibilityState !== "hidden";
    const now = () => { if (visible()) void load(); };
    // job-saved carries { jobId }; job-lifecycle-changed carries the job id itself.
    const saved = (event: Event) => { const detail = (event as CustomEvent<unknown>).detail; if (detail === jobId || (detail as { jobId?: unknown } | null)?.jobId === jobId) void load(); };
    void load(); const timer = setInterval(now, WATCHDOG_STATUS_POLL_MS);
    window.addEventListener("focus", now); document.addEventListener("visibilitychange", now); window.addEventListener(JOB_SAVED_EVENT, saved); window.addEventListener("job-lifecycle-changed", saved);
    return () => {
      controller.abort(); clearInterval(timer); clearTimeout(retry);
      window.removeEventListener("focus", now); document.removeEventListener("visibilitychange", now); window.removeEventListener(JOB_SAVED_EVENT, saved); window.removeEventListener("job-lifecycle-changed", saved);
    };
  }, [jobId]);
  return <WatchdogStatus.Provider value={status}>{children}</WatchdogStatus.Provider>;
}

export function useWatchdogActive(): boolean { return watchdogActive({ status: useContext(WatchdogStatus) ?? "unknown" }); }

/** Disables writes while retaining every existing read and source panel. */
export function WatchdogPanel({ children, status: suppliedStatus, disableControls = true }: { children: ReactNode; status?: string; disableControls?: boolean }) {
  const contextStatus = useContext(WatchdogStatus);
  const status = suppliedStatus ?? contextStatus;
  const job = { status: status ?? "unknown" };
  return <div data-testid="watchdog-panel" data-watchdog-active={watchdogActive(job)}>
    <fieldset disabled={disableControls && !watchdogActive(job)} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {children}
    </fieldset>
    {status === null ? <p role="status">Loading job status…</p> : watchdogUnavailableCopy(job) && <p role="status">{watchdogUnavailableCopy(job)}</p>}
  </div>;
}

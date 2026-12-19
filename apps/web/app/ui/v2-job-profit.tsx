"use client";
import { useEffect, useState } from "react";
import { v2JobProfitV1, type V2JobProfit as Profit } from "@jobguard/core";
import { JOB_SAVED_EVENT } from "./job-page-fetch";
import { PLAN_SAVED_EVENT } from "../(designed)/jobs/[id]/work/work-plan";
import { onTabReturn } from "../(designed)/designed-ui";

export function V2JobProfit({ jobId }: { jobId: string }) {
  const [state, setState] = useState<{ jobId: string; profit: Profit | null; failed: boolean } | null>(null);
  useEffect(() => {
    // V2 only: outside local V2 the flag is absent, so the job page makes no profit request.
    if (process.env.NEXT_PUBLIC_JOBGUARD_V2_PROFIT !== "1") return;
    let current = 0, closed = false;
    const load = async () => {
      const generation = ++current;
      // Never show an old figure while a newer save is being read.
      setState(null);
      try {
        const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/profit-so-far`, { cache: "no-store" });
        const profit = response.ok ? v2JobProfitV1.parse(await response.json()) : null;
        if (!closed && generation === current) setState({ jobId, profit, failed: response.status >= 500 });
      } catch { if (!closed && generation === current) setState({ jobId, profit: null, failed: true }); }
    };
    const saved = (event: Event) => {
      if ((event as CustomEvent<{ jobId: string }>).detail?.jobId === jobId) void load();
    };
    // Expected labour comes from the plan's assignments (DF-4), so a plan save changes it too. Day rates can change
    // on the crew page in another tab, so coming back to this one reads again: on focus, or when the tab becomes
    // visible with focus left in the address bar (Codex round 4), the same way the work plan does.
    void load();
    for (const name of [JOB_SAVED_EVENT, PLAN_SAVED_EVENT]) window.addEventListener(name, saved);
    const stopReturn = onTabReturn(() => void load());
    return () => {
      closed = true;
      for (const name of [JOB_SAVED_EVENT, PLAN_SAVED_EVENT]) window.removeEventListener(name, saved);
      stopReturn();
    };
  }, [jobId]);
  if (!state || state.jobId !== jobId || (!state.profit && !state.failed)) return null;
  return <section aria-label="Job profit so far" className="detail-block" aria-live="polite">
    <h2 id="job-profit">Job profit so far</h2>
    {state.profit ? <><p>{state.profit.summary}</p><p>{state.profit.notice}</p></>
      : <p>Job profit could not load. Refresh to try again.</p>}
  </section>;
}

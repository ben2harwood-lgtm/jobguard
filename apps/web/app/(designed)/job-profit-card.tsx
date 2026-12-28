"use client";
// CW-40d: "Job profit so far, including your crew's labour" on the job's Money tab, in plain words. Display only: the
// figures are the existing profit-so-far read (stored net pence), shown as they are, with what is missing said plainly.
import { useEffect, useState } from "react";
import { v2JobProfitV1, type V2JobProfit } from "@jobguard/core";
import { Card, money, onJobRefresh } from "./designed-ui";

const crewDays = (count: number) => count === 1 ? "1 crew-day" : `${count} crew-days`;

/** The card's lines. Nothing for a job with no accepted price: there is no budget to measure yet. */
export function profitLines(profit: V2JobProfit): string[] {
  if (!profit.quoted) return [];
  const lines = [`Quoted ${money(profit.quoted.pence)}, extras ${money(profit.approvedExtras.pence)}, spent ${money(profit.recordedCosts.pence)} so far.`];
  if (profit.leftInBudget) {
    const left = profit.leftInBudget.pence;
    lines.push(left < 0 ? `${money(-left)} over budget.` : `${money(left)} left in the budget.`);
  }
  const labour = profit.expectedLabour;
  if (labour) {
    const rated = labour.crewDays - labour.unratedCrewDays;
    if (rated > 0) lines.push(`Your crew's labour from the plan: about ${money(labour.cost.pence)} for ${crewDays(rated)}. This is an estimate from your day rates.`);
    if (labour.unratedCrewDays) lines.push(`${crewDays(labour.unratedCrewDays)} in the plan ${labour.unratedCrewDays === 1 ? "has" : "have"} no day rate yet, so ${labour.unratedCrewDays === 1 ? "it is" : "they are"} not counted.`);
  } else {
    lines.push("Your crew's labour isn't counted yet. Give your crew a day rate and put them on dated tasks in the plan.");
  }
  lines.push("All figures are before VAT. Spent counts only the costs recorded so far.");
  return lines;
}

export function JobProfitCard({ jobId }: { jobId: string }) {
  const [state, setState] = useState<{ jobId: string; profit: V2JobProfit | null } | null>(null);
  useEffect(() => {
    // Local V2 only, the same flag the job page's profit read uses.
    if (process.env.NEXT_PUBLIC_JOBGUARD_V2_PROFIT !== "1") return;
    let controller = new AbortController();
    const load = () => {
      controller.abort(); controller = new AbortController();
      const signal = controller.signal;
      void fetch(`/api/jobs/${encodeURIComponent(jobId)}/profit-so-far`, { cache: "no-store", signal })
        .then(async response => response.ok ? v2JobProfitV1.parse(await response.json()) : null)
        .catch(() => null)
        .then(profit => { if (!signal.aborted) setState({ jobId, profit }); });
    };
    load();
    const stop = onJobRefresh([jobId], load);
    return () => { controller.abort(); stop(); };
  }, [jobId]);
  const lines = state?.jobId === jobId && state.profit ? profitLines(state.profit) : [];
  if (!lines.length) return null;
  return <Card title="Job profit so far" id="job-profit-money">
    <div className="card-body" data-testid="job-profit-money">{lines.map(line => <p key={line}>{line}</p>)}</div>
  </Card>;
}

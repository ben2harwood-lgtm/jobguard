import { known, type AttentionJob, type Decisions, type JobFacts } from "../../(designed)/designed-ui";
import type { JobSummary } from "../../lib/contracts";
import { pounds } from "./amounts";

/** One thing that needs the builder: the words of the design brief, over the same rows To check lists. */
export type TodayItem = { key: string; jobId: string; who: string; line: string; title: string; sentence: string; button: string; href: string };

const beforeVat = (description: string) => `${description.replace(/[.\s]+$/u, "")}. Before VAT.`;

/**
 * One item for each link `useAttention` lists, so nothing on To check is missing here. Order: a price needed on a job
 * that is under way, then agreed and not on a bill (largest first), then open decisions, then waiting for a yes, then
 * other prices needed, then final-bill blockers. Equal items keep the read's order.
 */
export function todayItems(jobs: readonly JobSummary[], attention: readonly AttentionJob[],
  facts: Record<string, JobFacts> | null, decisions: Decisions | null): TodayItem[] {
  const ranked = attention.flatMap(entry => {
    const job = jobs.find(item => item.id === entry.id);
    if (!job) return [];
    const customer = known(job.customerLabel), who = [customer, job.title].filter(Boolean).join(", ");
    return entry.links.map((link, index) => {
      // `line` is the row's second line: who it is for and what it is, so two items on one job read differently.
      const item = (rank: number, title: string, sentence: string, button: string, about = sentence, pence = 0) =>
        ({ rank, pence, item: { key: `${job.id}:${index}`, jobId: job.id, who, line: `${customer || job.title}: ${about}`, title, sentence, button, href: link.href } });
      const row = facts?.[job.id]?.value?.catchAttention.find(value => link.href.endsWith(`#variation-${value.id}`));
      if (row?.status === "needs_price") return item(job.status === "live" ? 0 : 4, "An extra needs a price", row.description, "Price it");
      if (row?.status === "needs_approval") return item(3, `${pounds(row.pence)} extra waiting for a yes`, beforeVat(row.description), "Open the extra", row.description);
      if (row) return item(1, `${pounds(row.pence)} agreed, not on a bill`, beforeVat(row.description), "Open the extra", row.description, row.pence ?? 0);
      if (link.label === facts?.[job.id]?.blocker) return item(5, "The final bill is stuck", link.label, "Sort it out");
      const decision = decisions?.decisions.find(value => value.jobId === job.id && `${value.title}: ${value.detail}` === link.label);
      const [title, ...detail] = decision ? [decision.title, decision.detail] : link.label.split(": ");
      return item(2, title ?? link.label, detail.join(": "), "Answer it");
    });
  });
  return ranked.sort((a, b) => a.rank - b.rank || b.pence - a.pence).map(value => value.item);
}

export function todayHeading(count: number, everyCheckDone: boolean) {
  if (!everyCheckDone) return count === 0 ? "We couldn’t check everything." : `At least ${count} ${count === 1 ? "thing needs" : "things need"} you.`;
  if (count === 0) return "You’re all clear.";
  return count === 1 ? "One thing needs you." : `${count} things need you.`;
}

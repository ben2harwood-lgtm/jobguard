import type { z } from "zod";
import { siteAssignedJobsV2, siteMyExtrasV1 } from "@jobguard/core";

export type PhoneJob = z.infer<typeof siteAssignedJobsV2>["jobs"][number];
export type PhoneExtra = z.infer<typeof siteMyExtrasV1>["extras"][number];
export type Loaded<T> =
  | { kind: "loading" } | { kind: "signedOut" } | { kind: "refused" } | { kind: "failed" }
  | { kind: "ready"; items: T[]; truncated: boolean };

/** Both reads are today's site reads; their own server checks decide who may see them. */
export async function readPhone<T>(url: string, parse: (body: unknown) => { items: T[]; truncated: boolean }, read: typeof fetch = fetch): Promise<Loaded<T>> {
  try {
    const response = await read(url, { cache: "no-store" });
    if (response.status === 401) return { kind: "signedOut" };
    if (response.status === 403) return { kind: "refused" };
    if (!response.ok) return { kind: "failed" };
    return { kind: "ready", ...parse(await response.json()) };
  } catch {
    return { kind: "failed" };
  }
}

export const readJobs = (read: typeof fetch = fetch) => readPhone("/api/contractor/site/jobs", body => {
  const parsed = siteAssignedJobsV2.parse(body);
  return { items: parsed.jobs, truncated: parsed.truncated };
}, read);

export const readExtras = (read: typeof fetch = fetch) => readPhone("/api/contractor/site/extras", body => {
  const parsed = siteMyExtrasV1.parse(body);
  return { items: parsed.extras, truncated: parsed.truncated };
}, read);

const day = (value: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${value}T00:00:00Z`));

export const jobLine = (job: PhoneJob) =>
  [job.priority === "routine" ? "" : job.priority === "urgent" ? "Urgent" : "Emergency", job.dueOn ? `Due ${day(job.dueOn)}` : `Issued ${day(job.issuedOn)}`].filter(Boolean).join(". ");

export const today = (now: Date) => new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" }).format(now);

/** One word for where an extra has got to. "Go ahead" only for an approval on record; never a price. */
export function extraState(extra: PhoneExtra): { words: string; tone: "wait" | "go" | "stop" } {
  if (extra.state === "duplicate" || extra.outcome === "duplicate") return { words: "Already logged", tone: "wait" };
  if (extra.state === "withdrawn" || extra.outcome === "withdrawn") return { words: "Withdrawn", tone: "stop" };
  if (extra.outcome === "approved") return { words: "Go ahead", tone: "go" };
  if (extra.outcome === "rejected") return { words: "Not agreed", tone: "stop" };
  return { words: "Being checked", tone: "wait" };
}

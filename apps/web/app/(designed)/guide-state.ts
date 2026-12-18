"use client";

// CW-22 guided first job: where the builder is in the five practice steps. Kept in this browser only, per firm: it is
// a reminder of the next screen, never evidence. The server knows which job is the practice job (migration 2345).
import { z } from "zod";

export const GUIDE_STEPS = [
  { title: "Hear a job note", help: "This is a sample job note. Play it, or type or say your own job, then tap Make my draft." },
  { title: "Check the prices", help: "Check each line and its price. Change anything that's wrong, then save and confirm the list." },
  { title: "See the quote", help: "This is the quote your customer would get. Tap Preview this quote to see it. A practice job is never sent." },
  { title: "Add an extra", help: "Something extra came up on site? Add it with its price. On a real job the customer approves it by link." },
  { title: "See the final account", help: "Your quote plus the extra make the final account. On a real job the customer approves extras by link, then you send the final bill." },
] as const;
export const GUIDE_STEP_COUNT = GUIDE_STEPS.length;

/** The sample note the first step offers. Made-up names and prices only. */
export const SAMPLE_NOTE = "Bathroom refit for Mrs Patel at 12 Elm Road. Strip out the old suite, £400. Fit new toilet and basin, £650. Tile the shower wall, £480. Decorate the bathroom, £300.";

const guideV1 = z.object({
  active: z.boolean(),
  step: z.number().int().min(1).max(GUIDE_STEP_COUNT),
  jobId: z.uuid().nullable(),
  offered: z.boolean(),
});
export type Guide = z.infer<typeof guideV1>;
export const NO_GUIDE: Guide = { active: false, step: 1, jobId: null, offered: false };
export const GUIDE_EVENT = "cw22-guide-changed";

const key = (tenantId: string) => `cw22.guide.v1:${tenantId}`;

export function readGuide(tenantId: string): Guide {
  try {
    const parsed = guideV1.safeParse(JSON.parse(localStorage.getItem(key(tenantId)) ?? "null"));
    return parsed.success ? parsed.data : NO_GUIDE;
  } catch { return NO_GUIDE; }
}

export function writeGuide(tenantId: string, guide: Guide) {
  try { localStorage.setItem(key(tenantId), JSON.stringify(guide)); } catch { /* The steps still work without storage. */ }
  window.dispatchEvent(new Event(GUIDE_EVENT));
}

/** The screen each step happens on. Steps 3 and 4 share the job's Work page. */
export function stepPath(step: number, jobId: string | null): string {
  if (step === 1 || !jobId) return "/jobs/new?practice=1";
  if (step === 2) return `/jobs/${jobId}/review`;
  if (step === 3) return `/jobs/${jobId}/work`;
  if (step === 4) return `/jobs/${jobId}/work#variations-title`;
  return "/practice-job/final-account";
}

/** Whether this page is the step's page (path only). */
export function onStepPage(step: number, jobId: string | null, pathname: string): boolean {
  return stepPath(step, jobId).split(/[?#]/u)[0] === pathname;
}

/** Marks the job the first step just made as the firm's practice job. */
export async function markPracticeJob(jobId: string, pageSession: string | undefined): Promise<boolean> {
  try {
    const response = await fetch(`/api/v2-backend/jobs/${jobId}/practice`, { method: "POST",
      headers: { "content-type": "application/json", ...(pageSession ? { "x-jobguard-page-session": pageSession } : {}) } });
    return response.ok;
  } catch { return false; }
}

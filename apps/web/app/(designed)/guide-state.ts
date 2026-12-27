"use client";

// CW-22 guided first job: where the builder is in the five practice steps. Kept in this browser only, per firm and sign-in: it is
// a reminder of the next screen, never evidence. The server knows which job is the practice job (migration 2345).
import { z } from "zod";

export const GUIDE_STEPS = [
  { title: "Hear a job note", help: "This is a sample job note. Play it, or type or say your own job, then tap Make my draft." },
  { title: "Check the prices", help: "Check each line and its price, and answer the question. Change anything that's wrong, then confirm the list." },
  { title: "See the quote", help: "This is the quote your customer would get. Save it, then tap Preview this quote to see it. A practice job is never sent." },
  { title: "Add an extra", help: "Something extra came up on site? Say what it is and its price. On a real job you add extras on the job's Work page once it has started." },
  { title: "See the final account", help: "This is your final account. The extra waits here until your customer approves it by link, then it goes on the final bill." },
] as const;
export const GUIDE_STEP_COUNT = GUIDE_STEPS.length;

/** The sample note the first step offers. Made-up place and prices only, and no person's name. Each sentence after the
 * first is one priced line, so the draft reads four lines with their prices (checked in guide-state.test.ts). */
export const SAMPLE_NOTE = "Bathroom refit at 12 Elm Road. Fit a new toilet and basin, £650. Tile the shower wall, £480. Fit a heated towel rail, £180. Paint the walls and ceiling, £300.";

/** The made-up customer and site the practice job's quote is addressed to, so step 3 needs no typing. The email ends
 * in .invalid, as every practice email must, so nothing could ever reach a real inbox. */
export const SAMPLE_CUSTOMER = { version: "customer.v1", name: "Sample customer", type: "person", email: "sample.customer@practice.invalid" } as const;
export const SAMPLE_SITE = { version: "site.v1", addressLines: ["12 Elm Road"], town: "Sampletown", postcode: "AB1 2DE" } as const;

const guideV1 = z.object({
  active: z.boolean(),
  step: z.number().int().min(1).max(GUIDE_STEP_COUNT),
  jobId: z.uuid().nullable(),
  offered: z.boolean(),
  /** Step 4's sample extra. Kept in this browser only: a practice job never starts, so it holds no real extras. */
  extra: z.object({ description: z.string().min(1).max(200), pence: z.number().int().min(1).max(10_000_000) }).nullable().default(null),
});
export type Guide = z.infer<typeof guideV1>;
export const NO_GUIDE: Guide = { active: false, step: 1, jobId: null, offered: false, extra: null };
/** Step 4's pre-filled sample extra. */
export const SAMPLE_EXTRA = { description: "Replace a rotten floorboard", pence: 9_500 } as const;
export const GUIDE_EVENT = "cw22-guide-changed";

/** Who a stored guide belongs to: the firm and the signed-in session the page was loaded under (the one-way page-session
 * digest from /api/session). Practice firms can share a backing tenant, so the tenant alone is not a firm's identity;
 * with no verified session there is no scope, and nothing is read or written. A new sign-in starts the guide afresh,
 * and the practice job itself is found again from the server (the Practice job page). */
export type GuideScope = string;
export function guideScope(workspace: { tenantId: string; session: { pageSession?: string | undefined } } | null | undefined): GuideScope | null {
  const session = workspace?.session.pageSession;
  return workspace?.tenantId && session ? `${workspace.tenantId}:${session}` : null;
}

const key = (scope: GuideScope) => `cw22.guide.v2:${scope}`;

export function readGuide(scope: GuideScope | null): Guide {
  if (!scope) return NO_GUIDE;
  try {
    const parsed = guideV1.safeParse(JSON.parse(localStorage.getItem(key(scope)) ?? "null"));
    return parsed.success ? parsed.data : NO_GUIDE;
  } catch { return NO_GUIDE; }
}

export function writeGuide(scope: GuideScope | null, guide: Guide) {
  if (!scope) return;
  try { localStorage.setItem(key(scope), JSON.stringify(guide)); } catch { /* The steps still work without storage. */ }
  window.dispatchEvent(new Event(GUIDE_EVENT));
}

/** The screen each step happens on. Steps 1 to 3 are the real screens; 4 and 5 are practice screens, because extras
 * belong to a started job and a practice job is never started. */
export function stepPath(step: number, jobId: string | null): string {
  if (step === 1 || !jobId) return "/jobs/new?practice=1";
  if (step === 2) return `/jobs/${jobId}/review`;
  if (step === 3) return `/jobs/${jobId}/work`;
  if (step === 4) return "/practice-job/extra";
  return "/practice-job/final-account";
}

/** Whether this page is the step's page (path only). */
export function onStepPage(step: number, jobId: string | null, pathname: string): boolean {
  return stepPath(step, jobId).split(/[?#]/u)[0] === pathname;
}

/** The step to move on to when the builder has reached the next step's page by the screen's own button (the draft's
 * "Check and edit my draft", or Confirm, which opens the job's Work page), or null to stay. Steps 3 and 4 share a page,
 * so only an explicit Next moves between them. */
export function followedStep(guide: Guide, pathname: string): number | null {
  if (!guide.active || !guide.jobId || guide.step >= GUIDE_STEP_COUNT) return null;
  const next = guide.step + 1;
  return onStepPage(next, guide.jobId, pathname) && !onStepPage(guide.step, guide.jobId, pathname) ? next : null;
}

/** Whether the step's own work is saved. Steps 2 and 3 are read from the server: the list is confirmed (the job is no
 * longer a draft), and the quote has been previewed. Step 1 is done once its job is marked, and step 4 once the
 * sample extra is added. */
/** A signal that aborts when `parent` does or after `ms`, using only AbortController and a timer (AbortSignal.any and
 * AbortSignal.timeout are missing before Safari 17.4). Call `clear` once the read has answered. */
export function deadlineSignal(parent: AbortSignal, ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent.aborted) abort(); else parent.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, ms);
  return { signal: controller.signal, clear: () => { clearTimeout(timer); parent.removeEventListener("abort", abort); } };
}

export type StepStatus = "done" | "waiting" | "failed";

/** Like stepDone, but tells a failed or timed-out read ("failed") apart from work not yet saved ("waiting"). */
export async function stepStatus(guide: Guide, signal?: AbortSignal): Promise<StepStatus> {
  const { step, jobId } = guide;
  if (!jobId) return "waiting";
  if (step === 1 || step === GUIDE_STEP_COUNT) return "done";
  if (step === 4) return guide.extra !== null ? "done" : "waiting";
  try {
    const response = await fetch(step === 2 ? `/api/jobs/${jobId}/proposal` : `/api/jobs/${jobId}/quotes/delivery`, { cache: "no-store", signal: signal ?? null });
    if (!response.ok) return "failed";
    const body = await response.json() as { status?: unknown } | null;
    return (step === 2 ? typeof body?.status === "string" && body.status !== "draft" : body?.status === "previewed") ? "done" : "waiting";
  } catch { return "failed"; }
}

export async function stepDone(guide: Guide, signal?: AbortSignal): Promise<boolean> {
  return await stepStatus(guide, signal) === "done";
}

/** Addresses the practice job's quote to the sample customer and site, once, through the job's own parties route.
 * A job that already has a customer is left as it is. */
export async function addSampleParties(jobId: string): Promise<boolean> {
  try {
    const read = await fetch(`/api/jobs/${jobId}/parties`, { cache: "no-store" });
    if (!read.ok) return false;
    const view = await read.json() as { jobRevision?: unknown; current?: unknown };
    if (view.current) return true;
    if (typeof view.jobRevision !== "number") return false;
    const saved = await fetch(`/api/jobs/${jobId}/parties`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: "job-parties-command.v1", commandId: crypto.randomUUID(), action: "save_form",
        expectedJobRevision: view.jobRevision, expectedBindingId: null, customer: SAMPLE_CUSTOMER, customerRef: null,
        site: SAMPLE_SITE, savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
        payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false }) });
    return saved.ok;
  } catch { return false; }
}


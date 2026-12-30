"use client";

// Shared frame for the screens rebuilt from the approved clickable design (JobGuard reference
// implementation, 19 Oct 2026). Screens read only the app's existing routes and show only facts
// those routes return; anything else says it is not recorded yet. Existing working tools are
// hosted inside <Legacy>, which keeps the app's own styles (see tools/scope-reference-css.mjs).
import { GuideBar } from "./guide-bar";
import { guideScope } from "./guide-state";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { z } from "zod";
import { jobsResponseV1, sessionResponseV1, type JobSummary, type SessionView } from "../lib/contracts";
import { jobWorkspaceResponseV1 } from "@jobguard/api/workspace-contracts";
import { jobValueResponseV1, catchAttentionV1 } from "@jobguard/api/value-contracts";
import { practiceInvoiceResponseV1, practiceReceiptViewV1, type PracticeInvoiceResponse } from "@jobguard/api/customer-invoice-contracts";
import { deriveJobPaymentState, jobPaymentFacts, type JobPaymentState } from "../lib/invoice-payment-state";
import { jobStatusLabels } from "../ui/workspace-lifecycle";
import { useV2CloseOut } from "../ui/close-out-route";
import { finalCheckReadV1, foundOnToday } from "../ui/final-check-reveal-view";

const RAIL_ICONS: Record<string, string> = {
  home: "M3 10 12 3l9 7v11h-6v-7H9v7H3Z", jobs: "M4 6h16v15H4ZM8 6V3h8v3M4 11h16", bell: "M5 17h14l-2-3V9c0-7-10-7-10 0v5ZM10 21h4",
  money: "M3 21V12h4v9m3 0V7h4v14m3 0V2h4v19M2 21h21", more: "M5 12h.01M12 12h.01M19 12h.01", search: "m16 16 5 5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0",
  message: "M21 3H3v14h5v5l5-5h8ZM7 10h.01M12 10h.01M17 10h.01", settings: "M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1ZM16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  chevron: "m9 5 7 7-7 7", close: "m5 5 14 14M19 5 5 19", arrow: "M4 12h16m-6-6 6 6-6 6", plus: "M12 4v16M4 12h16", mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 11a7 7 0 0 0 14 0M12 18v3M8 21h8",
  people: "M3 21v-4c0-5 10-5 10 0v4M12 6a4 4 0 1 1-8 0 4 4 0 0 1 8 0M16 3c6 0 6 8 0 8m0 3c5 0 5 5 5 7", box: "m12 2 9 5v11l-9 5-9-5V7ZM3 7l9 5 9-5M12 12v11M7 5l9 5v6",
  file: "M5 2h9l5 5v15H5ZM14 2v6h5M8 12h8M8 16h8", helmet: "M3 17v-4a9 9 0 0 1 18 0v4ZM9 3v9M15 3v9M1 18h22M3 22h18",
  database: "M21 5c0 5-18 5-18 0s18-5 18 0ZM3 5v5c0 5 18 5 18 0V5M3 10v5c0 5 18 5 18 0v-5M3 15v5c0 5 18 5 18 0v-5", alert: "m12 2 10 20H2ZM12 8v6M12 17v1",
  pin: "M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0", calendar: "M3 5h18v17H3ZM7 2v6M17 2v6M3 11h18M7 15h2M13 15h2M7 19h2", check: "M4 12l5 5L20 4",
};
const ICONS: Record<string, string> = {
  search: "m16 16 5 5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0", layers: "m12 2 10 6-10 6L2 8ZM2 13l10 6 10-6M2 18l10 6 10-6",
  shield: "M12 2 3 6v6c0 5 9 10 9 10s9-5 9-10V6ZM8 12l3 3 5-6", alert: "M12 3 2 21h20ZM12 9v5M12 17v1", file: "M5 2h9l5 5v15H5ZM14 2v6h5M8 12h8M8 16h8",
  photo: "M3 7h4l2-3h6l2 3h4v14H3ZM16 13a4 4 0 1 1-8 0 4 4 0 0 1 8 0", people: "M4 22v-4c0-5 12-5 12 0v4M14 6a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  receipt: "M6 2h12v20l-3-2-3 2-3-2-3 2ZM9 8h6M9 12h6M9 16h4", money: "M16 6c-1-3-7-3-8 1-1 3 2 4 2 7 0 2-2 4-3 5h11M5 12h10",
};
export const PHOTOS = ["/design/assets/reference-job-martin.jpg", "/design/assets/reference-job-harper.jpg", "/design/assets/reference-job-ocean.jpg"];
const TABS = [["today", "Today", "home"], ["jobs", "Jobs", "jobs"], ["check", "To check", "bell"], ["money", "Money", "money"], ["more", "More", "more"]] as const;
const UNKNOWN = "Details needed";
const TENANT_KEY = "jobguard-designed-workspace";
export const PRACTICE_SESSION_GENERATION_KEY = "jobguard-practice-session-generation-v1";

export async function startPracticeSession() {
  const response = await fetch("/api/session", { method: "POST" });
  // This random namespace contains no credential and survives reloads in this tab.
  if (response.ok) sessionStorage.setItem(PRACTICE_SESSION_GENERATION_KEY, crypto.randomUUID());
  return response;
}

export function RailIcon({ name }: { name: string }) {
  return <svg className="rr-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"><path d={RAIL_ICONS[name] ?? RAIL_ICONS.file}/></svg>;
}
export function Icon({ name }: { name: string }) {
  return <svg className="icon" aria-hidden="true" viewBox="0 0 24 24"><path d={ICONS[name] ?? ICONS.file}/></svg>;
}
function Logo() {
  return <svg className="rr-logo-mark" viewBox="0 0 48 54" role="img" aria-label="Complete Works logo"><defs><linearGradient id="shield-gradient" x2="1" y2="1"><stop stopColor="#54e0dc"/><stop offset="1" stopColor="#06758e"/></linearGradient></defs><path d="M24 1 45 8v19c0 12-12 21-21 26C15 48 3 39 3 27V8Z" fill="url(#shield-gradient)"/><path d="M24 1v52c9-5 21-14 21-26V8Z" fill="#103643"/><path d="m24 10 12 4v12c0 7-6 13-12 17V30h-7v-9h13v-4l-6-2-7 3v8l-6 3V14Z" fill="#f6ffff"/><path d="M24 21h6v9h-6" fill="#64e5e4"/></svg>;
}
export function Tag({ tone = "", children }: { tone?: string; children: ReactNode }) { return <span className={`tag ${tone}`}>{children}</span>; }
export function Card({ title, sub, action, children, className = "", id }: { title: string; sub?: string; action?: ReactNode; children: ReactNode; className?: string; id?: string }) {
  return <section className={`card ${className}`} id={id}><div className="card-head"><div><h2>{title}</h2>{sub && <p>{sub}</p>}</div>{action}</div>{children}</section>;
}
export function Empty({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return <div className="empty"><div className="empty-icon"><Icon name="layers"/></div><h3>{title}</h3><p>{text}</p>{children}</div>;
}
export function Note({ tone = "", children }: { tone?: string; children: ReactNode }) { return <div className={`note ${tone}`}><Icon name={tone === "warning" ? "alert" : "shield"}/><div>{children}</div></div>; }
export function Head({ kicker, title, text, action }: { kicker: string; title: string; text: string; action?: ReactNode }) {
  return <div className="page-head"><div><div className="kicker">{kicker}</div><h2 tabIndex={-1}>{title}</h2><p>{text}</p></div>{action && <div className="head-buttons">{action}</div>}</div>;
}
/** An existing working tool shown inside a designed screen, keeping its behaviour. With `cards`, its
 * panels are restyled as design cards (design-tools.css); otherwise it keeps the app's own look. */
export function Legacy({ children, label, cards = false }: { children: ReactNode; label: string; cards?: boolean }) {
  return <section className={cards ? "jgd-legacy jgd-tools" : "jgd-legacy"} aria-label={label}>{children}</section>;
}

export const known = (value: string) => value && value !== UNKNOWN ? value : "";
const initials = (name: string) => name.split(/\s+/u).filter(Boolean).slice(0, 2).map(part => part[0]!.toUpperCase()).join("") || "JG";
export function money(pence: number | null | undefined) { return pence === null || pence === undefined ? "Not recorded yet" : `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; }
export function shortDate(iso: string) { const date = new Date(iso); return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" }); }
/** Lifecycle wording is separate from the saved acceptance amount below. */
export function quoteAccepted(status: JobSummary["status"]) {
  return ["accepted", "live", "invoiced", "paid"].includes(status);
}
export function quoteLine(job: Pick<JobSummary, "status" | "document">) {
  if (quoteAccepted(job.status)) return "Quote accepted";
  if (job.document.kind === "quote" && job.document.delivery === "delivered") return "Quote sent, waiting for the customer";
  if (job.document.delivery === "outcome_unknown") return "Quote sending needs checking";
  if (job.document.delivery === "queued") return "Quote waiting to send — not sent yet";
  if (job.document.kind === "unknown" && job.status !== "draft") return "Quote status not checked yet";
  return "Quote not sent yet";
}
export function documentLine(job: JobSummary) {
  const { kind, reference, delivery } = job.document;
  if (kind === "none") return "No quote sent yet";
  if (kind === "unknown") return "Open this job to check its documents";
  const name = `${kind === "quote" ? "Quote" : "Invoice"}${reference ? ` ${reference}` : ""}`;
  return delivery === "delivered" ? `${name} sent` : delivery === "queued" ? `${name} waiting to send — not sent yet` : delivery === "outcome_unknown" ? `${name} — we need to check whether it sent` : `${name} not sent`;
}
export const paymentLabels: Record<JobSummary["customerPayment"], string> = { not_due: "Customer payment not due yet", due: "Customer payment due", part_paid: "Customer has paid part", settled: "Customer has paid", unknown: "Payment not checked yet" };
export function statusTag(status: JobSummary["status"]) {
  const tone = status === "live" ? "blue" : status === "paid" || status === "accepted" ? "green" : status === "invoiced" ? "amber" : "";
  return <Tag tone={tone}>{jobStatusLabels[status]}</Tag>;
}
export function needsChecking(job: JobSummary) { return job.document.delivery === "queued" || job.document.delivery === "outcome_unknown" || job.customerPayment === "due"; }
export const siteOrTitle = (job: JobSummary) => known(job.siteLabel) || job.title;

/** `pageSession`, when given, binds the read to the session the page was loaded under (see /api/session). */
export async function readJson(url: string, signal?: AbortSignal, pageSession?: string) {
  const response = await fetch(url, { cache: "no-store", ...(signal ? { signal } : {}), ...(pageSession ? { headers: { "x-jobguard-page-session": pageSession } } : {}) });
  if (response.status === 401) throw new Error("UNAUTHENTICATED");
  if (response.status === 409) throw new Error("SESSION_CHANGED");
  if (response.status === 403 || response.status === 404) throw new Error("FORBIDDEN");
  if (!response.ok) throw new Error("UNAVAILABLE");
  return response.json() as Promise<unknown>;
}

export const jobValueV1 = z.object({
  version: z.literal("job-value.v1"), environment: z.literal("synthetic_demo"), jobId: z.guid(),
  foundAfterLock: jobValueResponseV1.shape.foundAfterLock,
  catchAttention: z.array(catchAttentionV1).default([]),
  approvedExtras: z.object({ pence: z.number().int().nullable(), sources: z.array(z.object({ id: z.guid() })).optional() }), invoicedGross: z.object({ pence: z.number().int().nullable() }),
  recordedGross: z.object({ pence: z.number().int().nullable() }), outstandingGross: z.object({ pence: z.number().int().nullable() }),
  pendingExtras: z.array(z.unknown()),
});
export type JobValue = z.infer<typeof jobValueV1>;
export const readValue = (jobId: string) => readJson(`/api/jobs/${encodeURIComponent(jobId)}/value`).then(raw => jobValueV1.parse(raw)).catch(() => null);

export const decisionsV1 = z.object({
  decisions: z.array(z.object({ id: z.string(), jobId: z.string(), jobLabel: z.string(), title: z.string(), detail: z.string(), classification: z.enum(["mandatory", "advisory"]), resolution: z.string() })),
  counts: z.object({ mandatory: z.number(), advisory: z.number(), pending: z.number() }),
});
export type Decisions = z.infer<typeof decisionsV1>;

export type Workspace = { session: SessionView; tenantId: string; pending: number; decisions: Decisions | null };
export type Load = { state: "loading" } | { state: "signed-out" } | { state: "changed" } | { state: "error" } | { state: "ready"; workspace: Workspace };

function chosenTenant(session: SessionView) {
  let saved = "";
  try { saved = localStorage.getItem(TENANT_KEY) ?? ""; } catch { /* storage unavailable */ }
  return session.tenants.find(tenant => tenant.id === saved)?.id ?? session.tenants[0]?.id;
}

export function useWorkspace(): [Load, () => void] {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    (async () => {
      try {
        const session = sessionResponseV1.parse(await readJson("/api/session"));
        // A designed page only works bound to its session: without a binding every later read would be unbound.
        if (!session.pageSession) throw new Error("UNAVAILABLE");
        const tenantId = chosenTenant(session);
        if (!tenantId) throw new Error("UNAVAILABLE");
        // A switch in another tab between these two reads is refused (409): never mount this page for the old session.
        const decisions = await readJson(`/api/decisions?tenantId=${encodeURIComponent(tenantId)}`, undefined, session.pageSession).then(raw => decisionsV1.parse(raw))
          .catch((error: unknown) => { if (error instanceof Error && (error.message === "SESSION_CHANGED" || error.message === "UNAUTHENTICATED")) throw error; return null; });
        if (current) setLoad({ state: "ready", workspace: { session, tenantId, pending: decisions?.counts.pending ?? 0, decisions } });
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (current) setLoad({ state: code === "UNAUTHENTICATED" ? "signed-out" : code === "SESSION_CHANGED" ? "changed" : "error" });
      }
    })();
    return () => { current = false; };
  }, [attempt]);
  return [load, () => { setLoad({ state: "loading" }); setAttempt(n => n + 1); }];
}

/**
 * The firm's jobs, reloaded on focus and on job events. `pageSession` binds every reload to the page's own session, so
 * after another tab signs in as someone else the list fails closed instead of showing that session's jobs.
 */
export function useJobs(tenantId: string, pageSession?: string) {
  const [saved, setSaved] = useState<{ tenantId: string; jobs: JobSummary[] | null; failed: boolean; changed?: boolean } | null>(null);
  useEffect(() => {
    let current = true, generation = 0;
    let controller: AbortController | undefined;
    let ids: string[] = [];
    const load = () => {
      const run = ++generation;
      controller?.abort(); controller = new AbortController();
      setSaved(null);
      void readJson(`/api/jobs?tenantId=${encodeURIComponent(tenantId)}`, controller.signal, pageSession).then(raw => {
        const parsed = jobsResponseV1.parse(raw);
        if (parsed.tenantId !== tenantId || parsed.jobs.some(job => job.tenantId !== tenantId)) throw new Error("WRONG_WORKSPACE_RESPONSE");
        if (current && run === generation) { ids = parsed.jobs.map(job => job.id); setSaved({ tenantId, jobs: parsed.jobs, failed: false }); }
      }).catch((error: unknown) => { if (current && run === generation) setSaved({ tenantId, jobs: null, failed: true, changed: error instanceof Error && error.message === "SESSION_CHANGED" }); });
    };
    load();
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<string | { jobId?: string }>).detail;
      const id = typeof detail === "string" ? detail : detail?.jobId;
      if (id && ids.includes(id)) load();
    };
    const returned = onTabReturn(load);
    for (const event of JOB_EVENTS) window.addEventListener(event, changed);
    return () => { current = false; controller?.abort(); returned(); for (const event of JOB_EVENTS) window.removeEventListener(event, changed); };
  }, [tenantId, pageSession]);
  return saved?.tenantId === tenantId ? saved : { jobs: null, failed: false, changed: false };
}

const penceV1 = z.number().int().safe().min(0).max(1_000_000_000_000);
const acceptanceReadV1 = z.object({ version: z.literal(1), environment: z.literal("synthetic_demo"), jobId: z.guid(),
  activeAcceptance: z.object({ totalPence: penceV1 }).nullable(),
});
const lockReadV1 = z.object({ version: z.literal("final-account-lock.view.v1"), jobId: z.guid(),
  lock: z.object({ id: z.guid(), tenantId: z.guid(), jobId: z.guid() }).nullable(),
  checkStatus: z.enum(["pending", "failed", "completed"]).nullable(),
  invoiceGuard: z.enum(["FINAL_ACCOUNT_LOCK_REQUIRED", "FINAL_CHECK_NOT_COMPLETE", "FINAL_CHECK_FAILED"]).nullable(),
});
export type JobFacts = { agreed: number | null | undefined; payment: JobPaymentState | null; value: JobValue | null;
  paidExtras?: { pilot?: true; invoiceIds: string[]; paidOn?: string };
  /** CW-34: the job is paid and has extras, but an answer left out what says whether they were on the bill. */
  paidExtrasUnknown?: true;
  blocker: string | null; checksAvailable: boolean;
  /** CW-12: unanswered items of a finished Final Check; null when unknown. Never counts towards checksAvailable. */
  found?: number | null;
  /** CW-12: false when a finished check's items could not be read, so Today never shows an all-clear over them. */
  foundAvailable?: boolean;
  /** CW-12: the bill is locked and its Final Check is still running, so Today reads again until it finishes. */
  checking?: boolean };
export const unavailableFacts: JobFacts = { agreed: undefined, payment: null, value: null, blocker: null, checksAvailable: false };
export const agreedLine = (facts?: JobFacts) => facts?.agreed === undefined ? "Agreed total unavailable" : facts.agreed === null ? "Nothing currently agreed" : `Agreed ${money(facts.agreed)}`;

/** Only builder-visible lock metadata is read here. No reveal items or hidden signals. */
export function projectBillCheck(raw: unknown, jobId: string, tenantId: string) {
  const view = lockReadV1.parse(raw);
  if (view.jobId !== jobId || (view.lock && (view.lock.jobId !== jobId || view.lock.tenantId !== tenantId))) throw new Error("WRONG_JOB_RESPONSE");
  if (!view.lock) return null;
  if (view.checkStatus === "failed" || view.invoiceGuard === "FINAL_CHECK_FAILED") return "Final Check failed — this bill stays locked. Open Work to review the Final Check.";
  if (view.checkStatus !== "completed" || view.invoiceGuard) return "Waiting for the Final Check — this bill stays locked. No invoice can be issued yet.";
  return null;
}
// Only count approved extras actually on the locked bill. A paid deposit, credit or
// approval added after issue cannot turn into a paid job.
const paidBill = z.object({
  lock: z.object({ finalAccountRevisionId: z.guid() }),
  account: z.object({ id: z.guid(), lines: z.array(z.object({ kind: z.string(), commercialRevisionId: z.guid().nullish() })) }),
});
/** null: an answer left something out, so this can't be said either way. Never read as "no extras". Anything that rules the
 * job out is looked at first, so a job that can't count is never "unknown" and never hides the yearly figure. A credit or
 * customer credit on ANY invoice of the job, final or stage, rules it out (Codex BD7 P1). */
function paidWithExtras(value: JobValue, invoices: PracticeInvoiceResponse["invoices"],
  stages: NonNullable<PracticeInvoiceResponse["stageInvoices"]>, raw: unknown): boolean | null {
  const extras = value.approvedExtras, paid = value.recordedGross.pence, invoiced = value.invoicedGross.pence, owed = value.outstandingGross.pence;
  // No approved extras is a null total: the server's own answer, not a missing one.
  if (!extras.pence || extras.pence < 0) return false;
  if (owed !== null && owed !== 0 || paid !== null && (paid <= 0 || invoiced !== null && paid !== invoiced) ||
      [...invoices, ...stages].some(i => Boolean(i.creditedPence) || i.customerCreditPence !== 0)) return false;
  if (!lockReadV1.parse(raw).lock) return false;
  const bill = paidBill.safeParse(raw), sources = extras.sources ?? [];
  if (!bill.success) return null;
  const { lock, account } = bill.data;
  if (account.id !== lock.finalAccountRevisionId || !invoices.some(i => i.finalAccountRevisionId === account.id)) return false;
  const billed = account.lines.filter(line => line.kind === "variation").map(line => line.commercialRevisionId);
  // A bill with no extras on it rules the job out even when the approvals' own list is missing.
  if (!billed.length || billed.every(Boolean) && !sources.every(source => billed.includes(source.id))) return false;
  return sources.length && billed.every(Boolean) && paid !== null && invoiced !== null && owed !== null &&
    invoices.every(i => i.creditedPence !== undefined && i.paidPence !== undefined) ? true : null;
}

// Today uses the latest payment day across the job, excluding reversed receipts: the final invoices' receipts and, on V2,
// its stage invoices' (Neon at c4716885: stages can pay the whole job, leaving the final invoice at 0 paid).
async function lastPaymentDay(invoices: PracticeInvoiceResponse["invoices"], stages: NonNullable<PracticeInvoiceResponse["stageInvoices"]>,
  read: (path: string) => Promise<unknown>) {
  let latest = "";
  for (const stage of stages) {
    if (!stage.paidPence) continue;
    if (!stage.lastPaidOn) throw new Error("RECEIPTS_UNAVAILABLE");
    if (stage.lastPaidOn > latest) latest = stage.lastPaidOn;
  }
  for (const invoice of invoices) {
    if (!invoice.paidPence) continue;
    const saved = practiceReceiptViewV1.parse(await read(`/customer-invoices/${invoice.id}/receipts`));
    if (saved.invoice.id !== invoice.id || saved.invoice.paidPence !== invoice.paidPence ||
        saved.invoice.balancePence !== 0 || saved.invoice.creditedPence !== 0) throw new Error("RECEIPTS_CHANGED");
    const active = saved.receipts.filter(receipt => !receipt.reversal);
    if (!active.length) throw new Error("RECEIPTS_UNAVAILABLE");
    for (const receipt of active) if (receipt.paidOn > latest) latest = receipt.paidOn;
  }
  return latest;
}

// v2: on JobGuard Ultimate the bill check reads V2's close-out read (the same lock view); main's read refuses a V2 session.
export async function readJobFacts(jobId: string, tenantId: string, signal?: AbortSignal, v2 = false, includePaymentDay = false): Promise<JobFacts> {
  const path = `/api/jobs/${encodeURIComponent(jobId)}`;
  // Establish workspace membership before reading private facts; UUIDs alone are not authority.
  const { job } = jobWorkspaceResponseV1.parse(await readJson(path, signal));
  if (job.id !== jobId || job.tenantId !== tenantId) throw new Error("WRONG_JOB_RESPONSE");
  signal?.throwIfAborted();
  let revoked = false, finished = false, checking = false;
  async function optional<T>(read: () => Promise<T>): Promise<T | undefined> {
    try { return await read(); } catch (error) {
      if (error instanceof Error && ["UNAUTHENTICATED", "FORBIDDEN"].includes(error.message)) revoked = true;
      return undefined;
    }
  }
  async function readBound(suffix: string) {
    const raw = await readJson(`${path}${suffix}`, signal);
    const identity = z.object({ jobId: z.guid(), tenantId: z.guid().optional() }).parse(raw);
    if (identity.jobId !== jobId || (identity.tenantId !== undefined && identity.tenantId !== tenantId)) throw new Error("WRONG_JOB_RESPONSE");
    return raw;
  }
  const [acceptance, payments, value, bill] = await Promise.all([
    optional(async () => acceptanceReadV1.parse(await readBound("/quotes/acceptance")).activeAcceptance),
    optional(async () => {
      const response = practiceInvoiceResponseV1.parse(await readBound("/customer-invoices"));
      // Q149B: the job's payment state counts its stage invoices; CW-34's paid-extras check reads the final invoices.
      return { pilot: response.pilot, invoices: response.invoices, stageInvoices: response.stageInvoices ?? [], payment: deriveJobPaymentState(jobPaymentFacts(response)) };
    }),
    optional(async () => {
      const value = jobValueV1.parse(await readBound("/value"));
      for (const row of [...value.foundAfterLock, ...value.catchAttention]) {
        const suffix = `#variation-${row.id}`;
        if (row.href !== `/jobs/${jobId}${suffix}` && row.href !== `/jobs/${jobId}/work${suffix}`) throw new Error("WRONG_CATCH_RESPONSE");
      }
      return value;
    }),
    optional(async () => {
      const raw = await readBound(v2 ? "/close-out/account" : "/final-account/lock");
      const blocker = projectBillCheck(raw, jobId, tenantId), view = lockReadV1.parse(raw);
      finished = Boolean(view.lock) && blocker === null && view.checkStatus === "completed";
      checking = Boolean(view.lock) && view.checkStatus !== "completed" && view.checkStatus !== "failed" && view.invoiceGuard !== "FINAL_CHECK_FAILED";
      return { raw, blocker };
    }),
  ]);
  const payment = payments?.payment, blocker = bill?.blocker;
  let paidExtras: JobFacts["paidExtras"];
  // "settled" is a cleared balance whose payment source was left out of the answer.
  const withExtras = v2 && acceptance && value && bill && !blocker && (payments?.payment.state === "paid" || payments?.payment.state === "settled")
    ? paidWithExtras(value, payments.invoices, payments.stageInvoices, bill.raw) : false;
  if (withExtras && payments) {
    const paidOn = includePaymentDay ? await optional(() => lastPaymentDay(payments.invoices, payments.stageInvoices, readBound)) : undefined;
    const payable = payments.pilot ? [...payments.invoices, ...payments.stageInvoices] : payments.invoices;
    paidExtras = { ...(payments.pilot && { pilot: true as const }), invoiceIds: payable.map(i => i.id), ...(paidOn && { paidOn }) };
  }
  signal?.throwIfAborted();
  if (revoked) return unavailableFacts;
  // A finished check's unanswered items go on Today. A failed read leaves the count unknown and marks it unavailable,
  // so Today says some checks could not be loaded rather than "No immediate action"; the other facts stand.
  let found: number | null = null, foundAvailable = true;
  if (finished) {
    try {
      const check = finalCheckReadV1.parse(await readJson(`${path}/final-check`, signal));
      if (check.state === "completed") found = check.items.filter(item => !item.disposition).length;
      else foundAvailable = false;
    } catch { signal?.throwIfAborted(); foundAvailable = false; }
  }
  return { ...(paidExtras && { paidExtras }), ...(withExtras === null && { paidExtrasUnknown: true as const }), agreed: acceptance === undefined ? undefined : acceptance?.totalPence ?? null, payment: payment ?? null,
    value: value ?? null, blocker: blocker ?? null, checksAvailable: blocker !== undefined && acceptance !== undefined && payment !== undefined && value !== undefined, found, foundAvailable, checking };
}
const JOB_EVENTS = ["job-lifecycle-changed", "job-saved", "jobguard:invoice-changed"];
/**
 * Calls `refresh` when the user comes back to this tab: window focus, or the page becoming visible again (which can
 * happen with focus left in the address bar). Every bound reload uses it, so a switch elsewhere is caught either way.
 */
export function onTabReturn(refresh: () => void) {
  const page = typeof document === "undefined" ? null : document;
  const visible = () => { if (page?.visibilityState !== "hidden") refresh(); };
  window.addEventListener("focus", refresh); page?.addEventListener("visibilitychange", visible);
  return () => { window.removeEventListener("focus", refresh); page?.removeEventListener("visibilitychange", visible); };
}
export function onJobRefresh(jobIds: readonly string[], refresh: () => void) {
  const changed = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail;
    const jobId = typeof detail === "string" ? detail : detail && typeof detail === "object" && "jobId" in detail ? detail.jobId : undefined;
    if (typeof jobId === "string" && jobIds.includes(jobId)) refresh();
  };
  const returned = onTabReturn(refresh);
  for (const name of JOB_EVENTS) window.addEventListener(name, changed);
  return () => { returned(); for (const name of JOB_EVENTS) window.removeEventListener(name, changed); };
}
/** Today reads a running Final Check again every 15 s, for up to 30 minutes. */
export const CHECKING_MS = 15_000, CHECKING_READS = 120;
/** CW-34: how long one round of the reads that are tried again may take. A job not read by then counts as not loaded. */
export const READ_ROUND_MS = 30_000;
/** Identity is part of the render key as well as the effect: old-company data is never rendered for one frame. */
/** `retryFailed` reads a job again quietly until all its facts are known, and never waits on one answer for longer than a round. */
export function useJobFacts(tenantId: string, jobIds: readonly string[], includePaymentDay = false, retryFailed = includePaymentDay) {
  const ids = JSON.stringify(jobIds);
  const v2 = useV2CloseOut();
  const key = `${tenantId}:${ids}:${v2}:${includePaymentDay}:${retryFailed}`;
  const [saved, setSaved] = useState<{ key: string; facts: Record<string, JobFacts> } | null>(null);
  useEffect(() => {
    let current = true, generation = 0;
    let controller: AbortController | undefined;
    const requested = JSON.parse(ids) as string[];
    // CW-12: while a locked bill's Final Check runs, read again quietly (no loading flash) until it finishes.
    let timer: ReturnType<typeof setTimeout> | undefined, roundTimer: ReturnType<typeof setTimeout> | undefined, quietReads = 0, polling = false;
    let facts: Record<string, JobFacts> = {};
    const load = (quiet = false, reread = requested) => {
      const run = ++generation;
      clearTimeout(timer); clearTimeout(roundTimer); if (!quiet) { quietReads = 0; polling = false; facts = {}; }
      controller?.abort(); const round = controller = new AbortController();
      const signal = round.signal;
      if (!quiet) setSaved(null);
      // One answer that never comes must not hold back the jobs that did load, or the next try.
      const tooLong = retryFailed ? new Promise<JobFacts>(resolve => {
        roundTimer = setTimeout(() => { resolve(unavailableFacts); round.abort(); }, READ_ROUND_MS);
      }) : null;
      const read = (id: string) => {
        const facts = readJobFacts(id, tenantId, signal, v2, includePaymentDay).catch(() => unavailableFacts);
        return tooLong ? Promise.race([facts, tooLong]) : facts;
      };
      void Promise.all(reread.map(async id => [id, await read(id)] as const))
        .then(entries => {
          if (!current || run !== generation) return;
          clearTimeout(roundTimer);
          facts = { ...facts, ...Object.fromEntries(entries) };
          setSaved({ key, facts });
          polling ||= requested.some(id => facts[id]?.checking);
          // Keep reading while a check runs, and through a failed read once polling has started, so one 503 never
          // stops Today from showing the result. Bounded either way.
          const waiting = polling && requested.some(id => facts[id]?.checking || !jobChecked(facts[id]));
          // CW-34: one failed read hides the whole yearly figure, so read those jobs, and only those, again.
          const again = waiting ? requested : retryFailed ? requested.filter(id => !paidExtrasKnown(facts[id]) || (includePaymentDay && facts[id]?.paidExtras && !facts[id].paidExtras.paidOn)) : [];
          if (again.length && quietReads < CHECKING_READS) { quietReads++; timer = setTimeout(() => load(true, again), CHECKING_MS); }
        });
    };
    load(); const cleanup = onJobRefresh(requested, () => load());
    return () => { current = false; clearTimeout(timer); clearTimeout(roundTimer); controller?.abort(); cleanup(); };
  }, [key, ids, tenantId, v2, includePaymentDay, retryFailed]);
  return saved?.key === key ? saved.facts : null;
}
export type AttentionLink = { label: string; href: string };
export type AttentionJob = { id: string; title: string; reasons: string[]; href: string; links: AttentionLink[] };
export function catchLabel(row: JobValue["catchAttention"][number]) {
  if (row.status === "needs_price") return `Needs a price: ${row.description}`;
  if (row.status === "needs_approval") return `${money(row.pence)} net proposed price awaiting approval: ${row.description}`;
  return `${money(row.pence)} net approved extra not yet invoiced: ${row.description}`;
}
export function attentionJobs(jobs: readonly JobSummary[], decisions: Decisions | null, facts: Record<string, JobFacts> | null): AttentionJob[] {
  return jobs.flatMap(job => {
    const links: AttentionLink[] = (facts?.[job.id]?.value?.catchAttention ?? []).map(row => ({ label: catchLabel(row), href: `/jobs/${job.id}/work#variation-${row.id}` }));
    for (const item of decisions?.decisions ?? []) {
      if (item.jobId === job.id && item.resolution === "open") links.push({ label: `${item.title}: ${item.detail}`, href: `/jobs/${job.id}/work#final-account-title` });
    }
    const blocker = facts?.[job.id]?.blocker;
    if (blocker) links.push({ label: blocker, href: `/jobs/${job.id}/work#final-account-title` });
    const found = facts?.[job.id]?.found;
    if (found) links.push({ label: foundOnToday(found), href: `/jobs/${job.id}/work#final-check` });
    return links.length ? [{ id: job.id, title: job.title, reasons: links.map(link => link.label), links, href: links[0]!.href }] : [];
  });
}
/** CW-34: whether this job is paid with extras on its bill is known, either way. */
export const paidExtrasKnown = (facts: JobFacts | undefined) => Boolean(facts?.checksAvailable) && !facts?.paidExtrasUnknown;
/** Every check Today needs for this job loaded, including a finished Final Check's items (CW-12). */
export const jobChecked = (facts: JobFacts | undefined) => Boolean(facts?.checksAvailable) && facts?.foundAvailable !== false;
export function useAttention(workspace: Workspace, jobs: JobSummary[] | null, facts: Record<string, JobFacts> | null, refreshKey = 0, jobsFailed = false) {
  const [saved, setSaved] = useState<{ key: string; decisions: Decisions | null } | null>(null);
  const ids = JSON.stringify((jobs ?? []).map(job => job.id));
  const key = `${workspace.tenantId}:${ids}:${refreshKey}`;
  useEffect(() => {
    let current = true, generation = 0;
    let controller: AbortController | undefined;
    const load = () => {
      const run = ++generation;
      controller?.abort(); controller = new AbortController();
      setSaved(null);
      void readJson(`/api/decisions?tenantId=${encodeURIComponent(workspace.tenantId)}`, controller.signal, workspace.session.pageSession).then(raw => {
        const identity = z.object({ tenantId: z.guid().optional() }).parse(raw);
        if (identity.tenantId !== undefined && identity.tenantId !== workspace.tenantId) throw new Error("WRONG_WORKSPACE_RESPONSE");
        return decisionsV1.parse(raw);
      }).catch(() => null)
        .then(decisions => { if (current && run === generation) setSaved({ key, decisions }); });
    };
    load(); const cleanup = onJobRefresh(JSON.parse(ids) as string[], load);
    return () => { current = false; controller?.abort(); cleanup(); };
  }, [workspace.tenantId, workspace.session.pageSession, ids, refreshKey, key]);
  const decisions = saved?.key === key ? saved.decisions : null;
  const items = attentionJobs(jobs ?? [], decisions, facts);
  const complete = jobs !== null && decisions !== null && facts !== null && jobs.every(job => jobChecked(facts[job.id]));
  const loading = !jobsFailed && (jobs === null || facts === null || saved?.key !== key);
  const failed = jobsFailed || (saved?.key === key && saved.decisions === null) || (facts !== null && (jobs ?? []).some(job => !jobChecked(facts[job.id])));
  return { items, complete, loading, failed };
}

const ROUTES: Record<string, string> = { today: "/today", jobs: "/jobs", check: "/check", money: "/money", more: "/more" };

export function Shell({ workspace, title, subtitle, active, onSearch, today = false, staticChrome = false, children }: { workspace: Workspace | null; title: string; subtitle: string; active: string; onSearch?: () => void; today?: boolean; staticChrome?: boolean; children: ReactNode }) {
  const router = useRouter();
  const [panel, setPanel] = useState<"messages" | "settings" | "search" | null>(null);
  // V2-SQ-A: "See it in Sent" links here with ?panel=sent&document=<id>, which opens Messages on that row.
  const [sentFocus, setSentFocus] = useState<string | null>(null);
  useEffect(() => { const query = new URLSearchParams(window.location?.search ?? ""); if (query.get("panel") === "sent") { setSentFocus(query.get("document")); setPanel("messages"); } }, []);
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => setNow(new Date()), []);
  const name = workspace?.session.principal.displayName ?? "";
  const firstName = name.split(/\s+/u)[0] ?? "";
  const company = workspace?.session.tenants.find(tenant => tenant.id === workspace.tenantId)?.name ?? "Your practice workspace";
  const go = (tab: string) => router.push(ROUTES[tab] ?? "/today");
  const greeting = now ? `Good ${now.getHours() < 12 ? "morning" : now.getHours() < 18 ? "afternoon" : "evening"}${firstName ? `, ${firstName}` : ""}.` : "";
  const date = now ? now.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" }).replace(",", "") : "";
  const search = onSearch ?? (() => setPanel("search"));
  return <div className={`rr-app ${today ? "rr-is-today" : "rr-is-inner"}`} data-persona="owner">
    <a className="skip" href="#main">Skip to content</a>
    <aside id="sidebar" className="rr-rail" inert={staticChrome}>
      <a className="rr-brand" href="/today" onClick={event => { event.preventDefault(); go("today"); }}><Logo/><div><strong>Complete Works</strong><p>Run the job.<br/>Protect the profit.<br/>Get paid.</p></div><span className="rr-beta">BETA</span></a>
      <nav className="rr-navigation" aria-label="Main navigation">{TABS.map(([id, label, icon]) => <button key={id} type="button" className={active === id ? "active" : ""} aria-current={active === id ? "page" : undefined} onClick={() => go(id)}><RailIcon name={icon}/><span>{label}</span>{id === "check" && <b>{workspace?.pending ?? 0}</b>}</button>)}</nav>
      <div className="rr-secondary-navigation"><button type="button" onClick={() => setPanel("search")}><RailIcon name="search"/><span>Search</span></button><button type="button" onClick={() => setPanel("messages")}><RailIcon name="message"/><span>Messages</span></button><button type="button" onClick={() => setPanel("settings")}><RailIcon name="settings"/><span>Settings</span></button></div>
      <button type="button" className="rr-account" onClick={() => setPanel("settings")}><span>{initials(name)}</span><div>{firstName || "Practice"}<small>Builder</small></div><RailIcon name="chevron"/></button>
      <div className="rr-rail-foot"><div className="rr-rail-photo"></div><p>BUILT<br/>FOR BUILDERS.<br/>BACKED BY<br/>EVIDENCE.</p></div>
    </aside>
    <main className="rr-main" id="main">
      <header className="rr-header"><div className="rr-company">{company.toUpperCase()}</div><h1>{title}</h1><p className="rr-subtitle">{subtitle}</p>
        <div className="rr-header-tools" inert={staticChrome}><button type="button" className="rr-search" onClick={search}><RailIcon name="search"/><span>Search jobs, suppliers, invoices...</span></button><button className="rr-round rr-notify" type="button" aria-label="Things needing attention" onClick={() => go("check")}><RailIcon name="bell"/>{(workspace?.pending ?? 0) > 0 && <i></i>}</button><button className="rr-round" type="button" aria-label={`${firstName || "Your"} profile`} onClick={() => setPanel("settings")}>{initials(name)}</button></div>
        <div className="rr-date"><span>{date}</span><span>{greeting}</span></div>
      </header>
      <div id="reference-content" className={today ? "" : "rr-inner-content"}>{children}{workspace && <GuideBar scope={guideScope(workspace)}/>}</div>
      <footer className="rr-footer"><span>Practice workspace · fictional records · no real messages, invoices or payments sent</span></footer>
    </main>
    <nav className="rr-mobile-nav" inert={staticChrome} aria-label="Mobile navigation">{TABS.map(([id, label, icon]) => <button key={id} type="button" className={active === id ? "active" : ""} aria-current={active === id ? "page" : undefined} onClick={() => go(id)}><RailIcon name={icon}/><span>{label}</span></button>)}</nav>
    {panel === "search" && <SearchEntry workspace={workspace} close={() => setPanel(null)}/>}
    {panel === "messages" && <MessagesEntry workspace={workspace} focus={sentFocus} close={() => setPanel(null)}/>}
    {panel === "settings" && workspace && <SettingsPanel workspace={workspace} close={() => setPanel(null)}/>}
  </div>;
}

export function Panel({ title, text, close, children }: { title: string; text: string; close: () => void; children?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); }, []);
  return <dialog ref={ref} className="rr-assist" aria-label={title} onClose={close}><div className="rr-assist-head"><h2>{title}</h2><button type="button" aria-label="Close" onClick={() => ref.current?.close()}><RailIcon name="close"/></button></div><p>{text}</p>{children}</dialog>;
}

const practiceSentV1 = z.object({ tenantId: z.string(), items: z.array(z.object({ kind: z.literal("quote"), sendId: z.string(), jobId: z.string(), jobTitle: z.string(),
  documentId: z.string(), reference: z.string(), documentVersion: z.number(), contentHash: z.string(), recipients: z.array(z.string()), sentAt: z.string(),
  status: z.enum(["queued", "simulated_delivery", "outcome_unknown", "cancelled"]), practice: z.literal(true) })) });
type PracticeSent = z.infer<typeof practiceSentV1>["items"][number];
const SENT_STATUS: Record<PracticeSent["status"], string> = { simulated_delivery: "Shown as sent", queued: "Waiting in the practice queue", outcome_unknown: "Outcome unknown, check it", cancelled: "Cancelled" };

export type SentRead = PracticeSent[] | "failed" | "changed" | "signed-out";

/**
 * Reads Sent for the session this page was loaded under. The route answers from whatever cookie the browser now holds,
 * so the page sends its own session binding and the route refuses (409) once another tab has signed in as someone else.
 * A page with no binding reads nothing.
 */
export async function readPracticeSent(pageSession: string | undefined, tenantId: string | undefined, signal?: AbortSignal): Promise<SentRead> {
  if (!pageSession || !tenantId) return "signed-out";
  try {
    const response = await fetch(`/api/practice-sent?tenantId=${encodeURIComponent(tenantId)}`, { cache: "no-store", headers: { "x-jobguard-page-session": pageSession }, ...(signal ? { signal } : {}) });
    if (response.status === 409) return "changed";
    if (response.status === 401) return "signed-out";
    if (!response.ok) return "failed";
    const data = practiceSentV1.parse(await response.json());
    // The rows must be for the workspace this page shows, never another one.
    return data.tenantId === tenantId ? data.items : "failed";
  } catch {
    return "failed";
  }
}

/**
 * Messages only for a verified workspace. The loading, signed-out, changed and error screens (and the fixture-only
 * mocks) have none, so they read nothing: Sent would otherwise answer for whatever cookie the browser now holds.
 */
export function MessagesEntry({ workspace, focus, close }: { workspace: Workspace | null; focus: string | null; close: () => void }) {
  if (!workspace) return <Panel title="Your messages" text="Open your practice workspace to see what you’ve sent. Nothing is read until it has loaded." close={close}/>;
  return <MessagesPanel pageSession={workspace.session.pageSession} tenantId={workspace.tenantId} focus={focus} close={close}/>;
}

/** Search only for a verified workspace: the no-workspace screens read nothing (no unbound, tenant-less jobs read). */
export function SearchEntry({ workspace, close }: { workspace: Workspace | null; close: () => void }) {
  if (!workspace) return <Panel title="Find it in Complete Works" text="Open your practice workspace to search its jobs. Nothing is read until it has loaded." close={close}/>;
  return <SearchPanel tenantId={workspace.tenantId} pageSession={workspace.session.pageSession} close={close}/>;
}

/** V2-SQ-A: Messages gains a Sent view of what this practice firm has "sent". Read only; every row says it was practice. */
function MessagesPanel({ pageSession, tenantId, focus, close }: { pageSession: string | undefined; tenantId: string | undefined; focus: string | null; close: () => void }) {
  const [view, setView] = useState<"sent" | "messages">("sent");
  const [items, setItems] = useState<SentRead | null>(null);
  // Choosing Sent again reads it again, so a page left open never keeps showing rows from before an account switch.
  const [reads, setReads] = useState(0);
  // Coming back to this tab reads again (rows cleared first), so rows from before a switch elsewhere never linger.
  useEffect(() => {
    const again = () => { if (document.visibilityState !== "hidden") setReads(n => n + 1); };
    window.addEventListener("focus", again); document.addEventListener("visibilitychange", again);
    return () => { window.removeEventListener("focus", again); document.removeEventListener("visibilitychange", again); };
  }, []);
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    setItems(null);
    void readPracticeSent(pageSession, tenantId, controller.signal).then(read => { if (live) setItems(read); });
    return () => { live = false; controller.abort(); };
  }, [pageSession, tenantId, reads]);
  useEffect(() => { if (focus && Array.isArray(items)) document.querySelector(`[data-sent-document="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: "nearest" }); }, [focus, items]);
  return <Panel title="Your messages" text="No real customer or supplier messages are connected to this practice workspace. Practice sends are listed under Sent." close={close}>
    <div className="rr-sent-tabs" role="tablist" aria-label="Messages views">{(["sent", "messages"] as const).map(id => <button key={id} type="button" role="tab" aria-selected={view === id} onClick={() => { if (id === "sent") setReads(n => n + 1); setView(id); }}>{id === "sent" ? "Sent" : "Messages"}</button>)}</div>
    {view === "messages" ? <div className="rr-empty-inbox"><RailIcon name="message"/><h3>No messages connected.</h3><p>Each job’s customer messages and diary are in its Records tab.</p></div>
      : items === null ? <p role="status">Loading…</p>
      : items === "failed" ? <p role="alert">The Sent list could not be loaded. Nothing was changed. Reload the page to try again.</p>
      : items === "changed" ? <p role="alert">Your practice session changed. Reload this page to see Sent.</p>
      : items === "signed-out" ? <p role="alert">You are signed out. Sign in again to see what you’ve sent.</p>
      : items.length === 0 ? <div className="rr-empty-inbox"><RailIcon name="message"/><h3>Nothing sent yet.</h3><p>When you send a practice quote it appears here.</p></div>
      : <ul className="rr-sent-list" aria-label="Sent">{items.map(item => <li key={item.sendId} data-sent-document={item.documentId} data-focused={focus === item.documentId ? "true" : undefined}>
        <strong>Quote {item.reference}, version {item.documentVersion}</strong>
        <span className="rr-sent-practice">Practice, not really sent</span>
        <small>To {item.recipients.join(", ")} · {new Date(item.sentAt).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })} · {SENT_STATUS[item.status]}</small>
        <small>Job: <a href={`/jobs/${item.jobId}/overview`}>{item.jobTitle}</a></small>
        <a className="rr-sent-open" href={`/api/jobs/${item.jobId}/quotes/artifacts/${item.documentId}`} data-content-hash={item.contentHash}>Open the exact quote</a>
        <small className="rr-sent-hash">Fingerprint {item.contentHash.slice(0, 12)}</small>
      </li>)}</ul>}
  </Panel>;
}

function SearchPanel({ tenantId, pageSession, close }: { tenantId: string; pageSession: string | undefined; close: () => void }) {
  const router = useRouter();
  const { jobs, failed, changed } = useJobs(tenantId, pageSession);
  const [term, setTerm] = useState("");
  const found = useMemo(() => (jobs ?? []).filter(job => `${job.title} ${job.siteLabel} ${job.customerLabel}`.toLowerCase().includes(term.toLowerCase())), [jobs, term]);
  return <Panel title="Find it in Complete Works" text="Search the practice jobs in this workspace." close={close}>
    <label className="rr-search-field">Search jobs<input type="search" placeholder="Try kitchen…" autoFocus value={term} onChange={event => setTerm(event.target.value)}/></label>
    <div className="rr-search-results">{failed ? <p role="alert">{changed ? "Your practice session changed. Reload this page to search its jobs." : "Your jobs could not be loaded. Nothing was changed."} <button type="button" className="btn small" onClick={() => window.location.reload()}>Reload</button></p> : jobs === null ? <p>Loading…</p> : found.length ? found.map(job => <button key={job.id} type="button" onClick={() => { close(); router.push(`/jobs/${job.id}/overview`); }}><strong>{job.title}</strong><small>{known(job.siteLabel) || jobStatusLabels[job.status]}</small><RailIcon name="arrow"/></button>) : <p>No matching practice jobs.</p>}</div>
  </Panel>;
}

function SettingsPanel({ workspace, close }: { workspace: Workspace; close: () => void }) {
  function choose(id: string) { try { localStorage.setItem(TENANT_KEY, id); } catch { /* storage unavailable */ } window.location.reload(); }
  return <Panel title={`${workspace.session.principal.displayName}’s practice workspace`} text="Signed in to a synthetic demo only. Nothing here can send a message, take a payment or create a Complete Works fee." close={close}>
    <div className="rr-profile-options">{workspace.session.tenants.map(tenant => <button key={tenant.id} type="button" aria-pressed={tenant.id === workspace.tenantId} onClick={() => choose(tenant.id)}>{tenant.id === workspace.tenantId ? "✓ " : ""}{tenant.name}</button>)}<a href="/more">Practice tools and contractor views →</a></div>
  </Panel>;
}

export function StateScreen({ load, retry, title, active = "jobs" }: { load: Load; retry: () => void; title: string; active?: string }) {
  const [busy, setBusy] = useState(false);
  const [startFailed, setStartFailed] = useState(false);

  async function startPractice(ownFirm: boolean) {
    setBusy(true);
    setStartFailed(false);
    try {
      if (ownFirm) {
        const current = await fetch("/api/session", { cache: "no-store" });
        if (current.status !== 401) {
          if (!current.ok) throw new Error("PRACTICE_START_FAILED");
          const session = sessionResponseV1.parse(await current.json());
          if (session.linkedCompany) {
            const identity = z.object({ csrfToken: z.string().min(1) }).parse(await readJson("/api/auth/session"));
            const entered = await fetch("/api/auth/practice", {
              method: "POST",
              headers: { "content-type": "application/json", "x-csrf-token": identity.csrfToken },
              body: JSON.stringify({ version: "linked-practice-company.v1", action: "enter" }),
            });
            if (!entered.ok) throw new Error("PRACTICE_START_FAILED");
            window.location.assign("/practice-company");
            return;
          }
        }
      }
      const response = ownFirm
        ? await fetch("/api/practice-company", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ version: "blank-practice-company.v1", action: "start" }),
          })
        : await startPracticeSession();
      if (!response.ok) throw new Error("PRACTICE_START_FAILED");
      retry();
    } catch {
      setStartFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const body = load.state === "loading" ? <Card title="Getting your jobs ready"><div className="card-body"><p aria-live="polite">Loading…</p></div></Card>
    : load.state === "signed-out" ? <Card title="Open the practice workspace">
      <div className="card-body">
        <div className="head-buttons">
          <button type="button" className="btn primary" disabled={busy} onClick={() => void startPractice(true)}>Start my own practice firm</button>
          <button type="button" className="btn" disabled={busy} onClick={() => void startPractice(false)}>Look around an example firm</button>
        </div>
        {busy && <p role="status">Opening your practice workspace…</p>}
        {startFailed && <p role="alert">The practice workspace couldn’t open. Please try again.</p>}
        <p style={{ marginTop: 18 }}>Made-up jobs only. Nothing is sent or charged.</p>
      </div>
    </Card>
    : load.state === "changed" ? <Card title="Your practice session changed"><div className="card-body"><p role="alert">Another tab signed in to a different practice session. Nothing was saved here. Reload to continue in that session.</p><div style={{ marginTop: 18 }}><button type="button" className="btn primary" onClick={retry}>Reload</button></div></div></Card>
    : <Card title="Your jobs did not load"><div className="card-body"><p role="alert">Nothing changed. Please try again.</p><div style={{ marginTop: 18 }}><button type="button" className="btn primary" onClick={retry}>Try again</button></div></div></Card>;
  return <Shell workspace={null} title={title} subtitle="One place to manage the job, spot problems early and know what comes next." active={active}><div className="rr-state">{body}</div></Shell>;
}

/** Loads the session, then renders a screen; handles sign-in, loading and failure in the design. */
export function Screen({ title, active, children }: { title: string; active: string; children: (workspace: Workspace) => ReactNode }) {
  const [load, retry] = useWorkspace();
  if (load.state !== "ready") return <StateScreen load={load} retry={retry} title={title} active={active}/>;
  return <Fragment key={load.workspace.tenantId}>{children(load.workspace)}</Fragment>;
}

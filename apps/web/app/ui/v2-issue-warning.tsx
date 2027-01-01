"use client";

import { jobValueResponseV1 } from "@jobguard/api/value-contracts";
import { finalCheckReadV1 } from "./final-check-reveal-view";
import { z } from "zod";
import type { finalAccountLockViewV1 } from "./final-account-lock";

type LockView = z.infer<typeof finalAccountLockViewV1>;

/** What the final invoice will leave out, read from the close-out view the Money screen already holds. */
export type IssueWarning = {
  /** Extras in the current final account that the locked account doesn't bill. */
  unbilled: Array<{ description: string; netPence: number }>;
  /** Lines the locked account bills at a different price from the current account (outside review). */
  changed: Array<{ description: string; lockedPence: number; nowPence: number }>;
  /** The account changed after it was locked, but how couldn't be read (or a line was taken off). */
  changedUnknown: boolean;
};

export type IssueFacts = {
  undecided: number;
  pending: Array<{ description: string; pence: number }>;
  drafts: string[];
  outside: string[];
};

/** A manual final_review capture is not a finding. Only the completed reveal for this lock can count unanswered items.
 * The value read distinguishes current proposals from approved revisions and excludes rejected prices. */
export async function readIssueFacts(view: LockView | null, signal: AbortSignal,
  read: (url: string, signal: AbortSignal) => Promise<unknown>): Promise<IssueFacts | null> {
  if (!view?.lock || !view.account || view.checkStatus !== "completed" || view.invoiceGuard) return null;
  const path = `/api/jobs/${encodeURIComponent(view.jobId)}`;
  try {
    const [reveal, money] = await Promise.all([read(`${path}/final-check`, signal), read(`${path}/value`, signal)]);
    const check = finalCheckReadV1.parse(reveal);
    const value = jobValueResponseV1.parse(money);
    if (signal.aborted || check.state !== "completed" || check.lockId !== view.lock.id || value.jobId !== view.jobId) return null;
    const included = new Set(view.account.lines.map(line => line.commercialRevisionId));
    return {
      undecided: check.items.filter(item => !item.disposition).length,
      pending: value.pendingExtras.map(({ description, pence }) => ({ description, pence })),
      drafts: [...view.captures.filter(row => row.state === "draft"), ...value.catchAttention.filter(row => row.status === "needs_price")]
        .map(row => row.description),
      outside: value.approvedExtras.sources.filter(source => !included.has(source.id)).map(source => source.label),
    };
  } catch { return null; }
}

export function hasOpenExtras(facts: IssueFacts) {
  return Boolean(facts.undecided || facts.pending.length || facts.drafts.length || facts.outside.length);
}

const lockedLinesV1 = z.object({ lines: z.array(z.object({ scopeItemId: z.string(), netPence: z.number().int() }).passthrough()) }).passthrough();

/**
 * The issue-screen line (found-money gap, 22 Dec). The final invoice bills the account as it was locked. Extras agreed
 * after that, and Final Check findings still to decide, are not on it. This only reads; it never blocks issuing.
 */
export function issueWarning(view: LockView): IssueWarning {
  const account = view.account;
  if (!account || !view.lock || account.id === view.lock.finalAccountRevisionId) return { unbilled: [], changed: [], changedUnknown: false };
  const locked = lockedLinesV1.safeParse((view.lock as { snapshot?: unknown }).snapshot);
  if (!locked.success) return { unbilled: [], changed: [], changedUnknown: true };
  // Outside review: compare each line's price with the locked one, not just which lines are there, so a billed extra
  // that went up is named even when another extra was added too.
  const lockedPrice = new Map(locked.data.lines.map(line => [line.scopeItemId, line.netPence]));
  const added = addedSinceLock(view);
  const changed = account.lines.filter(line => lockedPrice.has(line.scopeItemId) && lockedPrice.get(line.scopeItemId) !== line.netPence)
    .map(line => ({ description: line.description, lockedPence: lockedPrice.get(line.scopeItemId)!, nowPence: line.netPence }));
  const current = new Set(account.lines.map(line => line.scopeItemId));
  const removed = locked.data.lines.some(line => !current.has(line.scopeItemId));
  return { unbilled: added, changed, changedUnknown: removed || (added.length === 0 && changed.length === 0) };
}

/** SUPP-INV: the extras already on a final account newer than the locked one (not ones still waiting to join it). */
export function addedSinceLock(view: LockView): Array<{ description: string; netPence: number }> {
  const account = view.account;
  if (!account || !view.lock || account.id === view.lock.finalAccountRevisionId) return [];
  const locked = lockedLinesV1.safeParse((view.lock as { snapshot?: unknown }).snapshot);
  if (!locked.success) return [];
  const lockedScope = new Set(locked.data.lines.map(line => line.scopeItemId));
  return account.lines.filter(line => line.kind === "variation" && !lockedScope.has(line.scopeItemId) && line.netPence > 0)
    .map(({ description, netPence }) => ({ description, netPence }));
}

const pounds = (pence: number) => `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function V2IssueWarning({ jobId, view, facts }: { jobId: string; view: LockView; facts: IssueFacts | null | undefined }) {
  if (!view.lock || view.jobId !== jobId || view.invoiceGuard || view.checkStatus !== "completed") return null;
  const warning = issueWarning(view);
  if (!warning.unbilled.length && !warning.changed.length && !warning.changedUnknown && facts && !hasOpenExtras(facts)) return null;
  const work = `/jobs/${encodeURIComponent(jobId)}/work#final-account-title`;
  const rises = warning.changed.reduce((sum, item) => sum + Math.max(0, item.nowPence - item.lockedPence), 0);
  const total = warning.unbilled.reduce((sum, item) => sum + item.netPence, 0) + rises;
  return <div role="note" data-testid="v2-issue-warning" aria-label="Before you issue the final invoice">
    {(warning.unbilled.length > 0 || warning.changed.length > 0) && <>
      <p><strong>{total > 0 ? <>The final invoice won&apos;t include {pounds(total)} (before VAT) of extras agreed or changed after you locked the final account.</>
        : <>Some prices changed after you locked the final account.</>}</strong> It bills the account as you locked it.{warning.unbilled.length > 0 && <> Once the final invoice is issued, the extras go on their own invoice below.</>}</p>
      <ul>{warning.unbilled.map((item, index) => <li key={`a${index}`}>{sentence(item.description)}: {pounds(item.netPence)}</li>)}
        {warning.changed.map((item, index) => <li key={`c${index}`}>{sentence(item.description)}: {pounds(item.lockedPence)} when you locked it, now {pounds(item.nowPence)}</li>)}</ul>
    </>}
    {warning.changedUnknown && <p><strong>The final account has changed since you locked it.</strong> The final invoice bills the account as you locked it.</p>}
    {facts === undefined && <p role="status">Checking extras and Final Check…</p>}
    {facts === null && <p>Extras and Final Check could not be checked. Open Work and check them before issuing.</p>}
    {facts && facts.pending.length > 0 && <><p><strong>Waiting for approval.</strong> These proposed prices are separate from the agreed total.</p>
      <ul>{facts.pending.map((item, index) => <li key={index}>{sentence(item.description)}: {pounds(item.pence)} before VAT</li>)}</ul></>}
    {facts && facts.drafts.length > 0 && <p>Still to price or review: {facts.drafts.join(", ")}.</p>}
    {facts && facts.outside.length > 0 && <p>Approved changes missing from the current account: {facts.outside.join(", ")}. Rebuild the account in Work.</p>}
    {facts && facts.undecided > 0 && <p><strong>Final Check found {facts.undecided === 1 ? "1 thing" : `${facts.undecided} things`} you haven&apos;t decided yet.</strong> Anything you agree later won&apos;t be on the final invoice.</p>}
    <p><a href={work}>Check the extras and Final Check in Work</a>. You can still issue the invoice now.</p>
  </div>;
}

/** An extra typed in the diary can start lower case; the list shows it as a sentence. */
const sentence = (text: string) => text.charAt(0).toLocaleUpperCase("en-GB") + text.slice(1);

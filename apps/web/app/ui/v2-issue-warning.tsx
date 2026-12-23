"use client";

import { z } from "zod";
import type { finalAccountLockViewV1 } from "./final-account-lock";

type LockView = z.infer<typeof finalAccountLockViewV1>;

/** What the final invoice will leave out, read from the close-out view the Money screen already holds. */
export type IssueWarning = {
  /** Extras in the current final account, or agreed and waiting to join it, that the locked account doesn't bill. */
  unbilled: Array<{ description: string; netPence: number }>;
  /** Lines the locked account bills at a different price from the current account (outside review). */
  changed: Array<{ description: string; lockedPence: number; nowPence: number }>;
  /** The account changed after it was locked, but how couldn't be read (or a line was taken off). */
  changedUnknown: boolean;
  /** Final Check findings the builder hasn't answered or priced and approved yet. */
  undecided: number;
};

const lockedLinesV1 = z.object({ lines: z.array(z.object({ scopeItemId: z.string(), netPence: z.number().int() }).passthrough()) }).passthrough();
const UNDECIDED = new Set(["draft", "priced"]);

/**
 * The issue-screen line (found-money gap, 22 Dec). The final invoice bills the account as it was locked. Extras agreed
 * after that, and Final Check findings still to decide, are not on it. This only reads; it never blocks issuing.
 */
export function issueWarning(view: LockView): IssueWarning {
  const undecided = view.captures.filter(capture => capture.origin === "final_review" && UNDECIDED.has(capture.state)).length;
  const account = view.account;
  if (!account || !view.lock) return { unbilled: [], changed: [], changedUnknown: false, undecided };
  const pending = account.pending.filter(item => item.netPence > 0).map(({ description, netPence }) => ({ description, netPence }));
  if (account.id === view.lock.finalAccountRevisionId) return { unbilled: pending, changed: [], changedUnknown: false, undecided };
  const locked = lockedLinesV1.safeParse((view.lock as { snapshot?: unknown }).snapshot);
  if (!locked.success) return { unbilled: pending, changed: [], changedUnknown: true, undecided };
  // Outside review: compare each line's price with the locked one, not just which lines are there, so a billed extra
  // that went up is named even when another extra was added too.
  const lockedPrice = new Map(locked.data.lines.map(line => [line.scopeItemId, line.netPence]));
  const added = account.lines.filter(line => line.kind === "variation" && !lockedPrice.has(line.scopeItemId) && line.netPence > 0)
    .map(({ description, netPence }) => ({ description, netPence }));
  const changed = account.lines.filter(line => lockedPrice.has(line.scopeItemId) && lockedPrice.get(line.scopeItemId) !== line.netPence)
    .map(line => ({ description: line.description, lockedPence: lockedPrice.get(line.scopeItemId)!, nowPence: line.netPence }));
  const current = new Set(account.lines.map(line => line.scopeItemId));
  const removed = locked.data.lines.some(line => !current.has(line.scopeItemId));
  return { unbilled: [...added, ...pending], changed, changedUnknown: removed || (added.length === 0 && changed.length === 0), undecided };
}

const pounds = (pence: number) => `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * finalIssued: whether the job's saved invoices hold its final invoice (the issue panel reads them). Until that is
 * known (null) the before-issue wording stays.
 */
export function V2IssueWarning({ jobId, view, finalIssued = null }: { jobId: string; view: LockView; finalIssued?: boolean | null }) {
  const warning = issueWarning(view);
  if (!warning.unbilled.length && !warning.changed.length && !warning.changedUnknown && !warning.undecided) return null;
  const work = `/jobs/${encodeURIComponent(jobId)}/work#final-account-title`;
  if (finalIssued === true) return <NotInvoiced work={work} warning={warning} noVat={noVatOn(view)}/>;
  const rises = warning.changed.reduce((sum, item) => sum + Math.max(0, item.nowPence - item.lockedPence), 0);
  const total = warning.unbilled.reduce((sum, item) => sum + item.netPence, 0) + rises;
  return <div role="note" data-testid="v2-issue-warning" aria-label="Before you issue the final invoice">
    {(warning.unbilled.length > 0 || warning.changed.length > 0) && <>
      <p><strong>{total > 0 ? <>This invoice won&apos;t include {pounds(total)} (before VAT) of extras agreed or changed after you locked the final account.</>
        : <>Some prices changed after you locked the final account.</>}</strong> It bills the account as you locked it.</p>
      <ul>{warning.unbilled.map((item, index) => <li key={`a${index}`}>{sentence(item.description)}: {pounds(item.netPence)}</li>)}
        {warning.changed.map((item, index) => <li key={`c${index}`}>{sentence(item.description)}: {pounds(item.lockedPence)} when you locked it, now {pounds(item.nowPence)}</li>)}</ul>
    </>}
    {warning.changedUnknown && <p><strong>The final account has changed since you locked it.</strong> This invoice bills the account as you locked it.</p>}
    {warning.undecided > 0 && <p><strong>Final Check found {warning.undecided === 1 ? "1 thing" : `${warning.undecided} things`} you haven&apos;t decided yet.</strong> Anything you agree later won&apos;t be on this invoice.</p>}
    <p><a href={work}>Check the extras and Final Check in Work</a>. You can still issue the invoice now.</p>
  </div>;
}

/** The account's own VAT: a final account that charges no VAT on a positive net amount is a no-VAT job (CW-11c). */
function noVatOn(view: LockView) {
  const totals = view.account?.totals;
  return !!totals && totals.net.pence > 0 && totals.tax.pence === 0;
}

/**
 * NOT-INVOICED (coordinator 23 Dec, found-money gap): once the final invoice is issued, an extra agreed after the lock
 * (or a price that went up) is on no issued invoice. A pilot builder must not lose track of money they're owed, so the
 * Money card names each one with its amount and VAT basis. It only reads: no totals change and there is no button,
 * because extra work can't be invoiced after the final invoice until the extra-work invoice lands.
 */
function NotInvoiced({ work, warning, noVat }: { work: string; warning: IssueWarning; noVat: boolean }) {
  const basis = (pence: number) => noVat ? `${pounds(pence)}, no VAT` : `${pounds(pence)} before VAT`;
  const rises = warning.changed.filter(item => item.nowPence > item.lockedPence);
  const count = warning.unbilled.length + rises.length;
  const total = warning.unbilled.reduce((sum, item) => sum + item.netPence, 0) + rises.reduce((sum, item) => sum + item.nowPence - item.lockedPence, 0);
  return <div role="note" data-testid="v2-not-invoiced" aria-label="Not invoiced yet">
    {count > 0 && <>
      <p><strong>{count === 1 ? <>This extra isn&apos;t invoiced yet.</> : <>These extras aren&apos;t invoiced yet: {basis(total)}.</>}</strong></p>
      <ul>{warning.unbilled.map((item, index) => <li key={`a${index}`}>{sentence(item.description)}: {basis(item.netPence)}</li>)}
        {rises.map((item, index) => <li key={`c${index}`}>{sentence(item.description)}: {pounds(item.lockedPence)} on the final invoice, now {pounds(item.nowPence)}, so {basis(item.nowPence - item.lockedPence)} isn&apos;t invoiced</li>)}</ul>
      <p>The final invoice bills the account as you locked it, so {count === 1 ? "this isn't" : "these aren't"} on it. It&apos;s still money you&apos;re owed.</p>
    </>}
    {warning.changedUnknown && count === 0 && <p><strong>The final account has changed since the final invoice.</strong> Check what changed in Work: it isn&apos;t on the final invoice.</p>}
    {warning.undecided > 0 && <p><strong>Final Check found {warning.undecided === 1 ? "1 thing" : `${warning.undecided} things`} you haven&apos;t decided yet.</strong> Anything you agree now won&apos;t be on the final invoice.</p>}
    <p><a href={work}>See them in Work</a>.</p>
  </div>;
}

/** An extra typed in the diary can start lower case; the list shows it as a sentence. */
const sentence = (text: string) => text.charAt(0).toLocaleUpperCase("en-GB") + text.slice(1);

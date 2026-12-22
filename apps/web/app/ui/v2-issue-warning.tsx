"use client";

import { z } from "zod";
import type { finalAccountLockViewV1 } from "./final-account-lock";

type LockView = z.infer<typeof finalAccountLockViewV1>;

/** What the final invoice will leave out, read from the close-out view the Money screen already holds. */
export type IssueWarning = {
  /** Extras in the current final account, or agreed and waiting to join it, that the locked account doesn't bill. */
  unbilled: Array<{ description: string; netPence: number }>;
  /** The account changed after it was locked, but which lines changed couldn't be read. */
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
  if (!account || !view.lock) return { unbilled: [], changedUnknown: false, undecided };
  const pending = account.pending.filter(item => item.netPence > 0).map(({ description, netPence }) => ({ description, netPence }));
  if (account.id === view.lock.finalAccountRevisionId) return { unbilled: pending, changedUnknown: false, undecided };
  const locked = lockedLinesV1.safeParse((view.lock as { snapshot?: unknown }).snapshot);
  if (!locked.success) return { unbilled: pending, changedUnknown: true, undecided };
  const added = addedSinceLock(view);
  return { unbilled: [...added, ...pending], changedUnknown: added.length === 0, undecided };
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

export function V2IssueWarning({ jobId, view }: { jobId: string; view: LockView }) {
  const warning = issueWarning(view);
  if (!warning.unbilled.length && !warning.changedUnknown && !warning.undecided) return null;
  const work = `/jobs/${encodeURIComponent(jobId)}/work#final-account-title`;
  const total = warning.unbilled.reduce((sum, item) => sum + item.netPence, 0);
  return <div role="note" data-testid="v2-issue-warning" aria-label="Before you issue the final invoice">
    {warning.unbilled.length > 0 && <>
      <p><strong>The final invoice doesn&apos;t include {pounds(total)} of extras agreed after you locked the final account.</strong> It bills the account as you locked it. Once the final invoice is issued, the extras go on their own invoice below.</p>
      <ul>{warning.unbilled.map((item, index) => <li key={index}>{sentence(item.description)}: {pounds(item.netPence)}</li>)}</ul>
    </>}
    {warning.changedUnknown && <p><strong>The final account has changed since you locked it.</strong> The final invoice bills the account as you locked it.</p>}
    {warning.undecided > 0 && <p><strong>Final Check found {warning.undecided === 1 ? "1 thing" : `${warning.undecided} things`} you haven&apos;t decided yet.</strong> Anything you agree later won&apos;t be on the final invoice.</p>}
    <p><a href={work}>Check the extras and Final Check in Work</a>. You can still issue the invoice now.</p>
  </div>;
}

/** An extra typed in the diary can start lower case; the list shows it as a sentence. */
const sentence = (text: string) => text.charAt(0).toLocaleUpperCase("en-GB") + text.slice(1);

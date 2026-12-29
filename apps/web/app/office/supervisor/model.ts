/** What the supervisor's and commercial manager's home shows, worked out from reads the app already makes (DB-E3). */
export type SupervisorExtra = Readonly<{
  extraId: string; jobId: string; orderReference: string; description: string; note: string; state: string;
  hasPhoto: boolean; residentConfirmed: boolean; quotedPence: number | null; netPence: number | null; requestId: string | null;
  nextStepIndex: number | null; nextStepRole: string | null; linkIssued: boolean; outcome: string | null;
  orderLines?: ReadonlyArray<{ code: string; quantity: string }> | null;
  claim?: { sorCode: string | null; claimedQuantity: string | null } | null;
  orderChangedSincePrice?: boolean | null;
}>;
export type QueueRow = Readonly<{ variation_id: string; request_id: string; step_index: number; overdue: boolean; escalated: boolean }>;
export type Waiting = SupervisorExtra & Readonly<{ pence: number | null; overdue: boolean; escalated: boolean }>;
export type HomeData = Readonly<{
  role: string; extras: readonly SupervisorExtra[]; queue: readonly QueueRow[];
  /** Null when the work list could not be read, or could not read every extra: then "nothing is waiting" is never said. */
  toWithdraw: number | null;
}>;

export const supervisorRoles: readonly string[] = ["supervisor", "commercial_manager"];

export function supervisorHome({ role, extras, queue, toWithdraw }: HomeData) {
  // Exactly the condition under which today's screen offers Approve: this person is queued at the extra's next step.
  const waiting: Waiting[] = extras.flatMap(extra => {
    const row = extra.state === "awaiting_approval" && !extra.outcome
      ? queue.find(q => q.variation_id === extra.extraId && q.request_id === extra.requestId && q.step_index === extra.nextStepIndex) : undefined;
    return row ? [{ ...extra, pence: extra.netPence ?? extra.quotedPence, overdue: row.overdue, escalated: row.escalated }] : [];
  });
  const total = waiting.every(extra => extra.pence !== null) ? waiting.reduce((sum, extra) => sum + extra.pence!, 0) : null;
  const toSubmit = role === "supervisor" ? extras.filter(x => x.state === "logged" && x.quotedPence !== null && x.requestId === null).length : 0;
  const toSend = role === "commercial_manager" ? extras.filter(x => x.state === "awaiting_approval" && x.nextStepRole === "client_approver" && !x.linkIssued && !x.outcome).length : 0;
  const also = [
    ...(toSubmit ? [toSubmit === 1 ? "One priced extra is ready to submit." : `${toSubmit} priced extras are ready to submit.`] : []),
    ...(toSend ? [toSend === 1 ? "One extra to send to the client." : `${toSend} extras to send to the client.`] : []),
    ...(toWithdraw ? [toWithdraw === 1 ? "One extra to withdraw." : `${toWithdraw} extras to withdraw.`] : []),
  ];
  return { waiting, total, also, complete: toWithdraw !== null };
}

export function supervisorHeading(count: number): string {
  return count === 0 ? "Nothing to approve." : count === 1 ? "One extra needs your decision." : `${count} extras need your decision.`;
}

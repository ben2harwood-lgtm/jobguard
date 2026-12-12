"use client";
import { createContext, useContext, type ReactNode } from "react";

// Q153: on a V2 job page, close-out commands go to V2's own route (Q74 V2-G6A, #1330), which runs main's own
// final-account, lock and Final Check code with V2's firm and owner checks. Main's command routes refuse a V2 session.
// The final account and lock reads go there too: main's reads refuse a V2 session once an account exists. Its read is
// main's own lock view (final-account-lock.view.v1), which carries the final account. Final Check reads stay on main's
// route, which V2's observation read answers (#1361).
const CloseOutRoute = createContext(false);

export function V2CloseOutRoute({ children }: { children: ReactNode }) {
  return <CloseOutRoute.Provider value>{children}</CloseOutRoute.Provider>;
}

export function useV2CloseOut() { return useContext(CloseOutRoute); }

/** Where a close-out command posts. The body is the same versioned command on both routes. */
export function closeOutCommandPath(jobId: string, v2: boolean, mainRoute: string) {
  return v2 ? `/api/jobs/${jobId}/close-out/account` : `/api/jobs/${jobId}/${mainRoute}`;
}

/** Where the final account and lock are read: V2's close-out read on a V2 job page, else main's route. */
export function closeOutReadPath(jobId: string, v2: boolean, mainRoute: string) {
  return v2 ? `/api/jobs/${jobId}/close-out/account` : `/api/jobs/${jobId}/${mainRoute}`;
}

/** The final account inside V2's close-out read, in main's final-account read shape. Anything else is refused. */
export function finalAccountFromCloseOut(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || (raw as { version?: unknown }).version !== "final-account-lock.view.v1") throw new Error("CLOSE_OUT_READ_INVALID");
  const { jobId, account } = raw as { jobId?: unknown; account?: unknown };
  return { version: 1, environment: "synthetic_demo", jobId, account };
}

/** Plain words for the refusals only V2's close-out route gives. */
export const V2_CLOSE_OUT_MESSAGES = {
  WORK_PLAN_EDITOR_REQUIRED: "Only the firm's owner can build, review or complete the final account.",
  V2_STAGE_DRAFT_OPEN: "A deposit or stage draft is still open. Issue it or withdraw it in the payment schedule, then complete the final account.",
  V2_INVOICE_NUMBERING_PENDING: "Issuing the final invoice on this job comes next. Nothing was issued.",
} as const;

export function v2CloseOutMessage(code: string) {
  return Object.hasOwn(V2_CLOSE_OUT_MESSAGES, code) ? V2_CLOSE_OUT_MESSAGES[code as keyof typeof V2_CLOSE_OUT_MESSAGES] : null;
}

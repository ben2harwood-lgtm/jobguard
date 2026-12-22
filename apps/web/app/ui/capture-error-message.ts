// V2-SQ-I-1 (TOMMY-DEMO, copied from #918): what "Make my draft" says when the capture is refused.
// Only an empty description gets the plain line; every other refusal keeps today's text.
// CW-35: no server code is shown to the builder.
export function captureErrorMessage(code: string | undefined, emptyInput: boolean): string {
  if (code === "CAPTURE_ID_REUSED") return "These work details conflict with an earlier draft. Your text is still here and the earlier draft is unchanged. Copy your text before returning to Jobs to start a new draft.";
  if (code === "SESSION_CHANGED") return "You've signed in to a different account in another tab, so this draft wasn't made. Your text is still here, but reloading clears it: copy it first, then reload this page to carry on.";
  if (code === "INVALID_CAPTURE" && emptyInput) return "We could not make the draft: add the work details first. Your original text is still here; change it or try again.";
  return "We could not make the draft. Your original text is still here; change it or try again.";
}

// CW-03: the plain words the builder sees, in one list. The left-hand words must not appear in rendered copy in the
// designed builder app (CW-20a checks it); technical identifiers sit behind a closed "Technical details" disclosure.
export const PLAIN_WORDS = [
  ["Reconciliation", "What you’ve checked"],
  ["Coverage diff", "What’s priced"],
  ["Choose disposition", "Choose"],
  ["Disposition", "Status"],
  ["Rebuild from approved sources", "Update with approved extras"],
  ["Accepted baseline", "Agreed price (before VAT)"],
  ["Add proposed variation", "Add extra"],
  ["Approve exact revision", "Approve this price"],
  ["Review cards (including split/merged history)", "Lines to check"],
  ["Source excerpts", "What you said"],
  ["jobs-on-the-go meter", "(sentence dropped)"],
  ["GBP ", "£"],
  ["JobGuard", "Complete Works"],
] as const;

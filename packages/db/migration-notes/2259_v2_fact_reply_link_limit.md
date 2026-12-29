# OF-02 · reply-link limit · RED

2259 runs only in jobguard_v2_local, in the V2 bootstrap after 2158/2159 (and 2238); the shared runner and every
main database treat it as a no-op. It redefines 2158's app.v2_fact_reply_scope_open with 2158's body and one change
in order. Before, the global count of failed token attempts was checked first, so 20 made-up tokens in ten minutes
refused every customer reply link (open and answer) until the window passed. Now the token is looked up first and a
live link (unexpired, not cancelled) always opens. The count applies only to tokens that open nothing, and while it
is at 20 or more such a token is refused without adding another failure row, so the failure table stays bounded.

Unchanged: signature, SECURITY DEFINER, search_path, owner (jobguard_migration, via SET LOCAL ROLE as in 2158) and
grants (CREATE OR REPLACE keeps them); the one-scope-per-transaction refusal; the per-request advisory lock before
the scope row is filled in; the scope row is removed on refusal; the scope and failure tables. Tokens are 256 random
bits, so letting a live link past the count gives no guessing advantage. No table, data or grant changes.

Proof (tools/v2/seed.integration.test.mjs, "OF-02"): with 20+ recent failures a live link still opens and takes its
answer, while a made-up, cancelled or expired token is refused and adds no failure row; under the limit a refusal
still adds one; owner/security/config/grants match 2158's; 2259 is safe to run twice.

Rollback: rerun 2158's definition of app.v2_fact_reply_scope_open in the V2 database (forward fix preferred).

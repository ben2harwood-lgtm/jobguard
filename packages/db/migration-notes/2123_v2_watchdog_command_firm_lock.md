# 2123 · Firm lock on the watchdog command tables (V2-AUTH-1)

The checked V2 bootstrap applies 2123 after 2122. The shared runner leaves databases
without the dedicated V2 database name and firm policy untouched.

0096 gave `app.watchdog_command_identity`, `app.watchdog_command_result` and
`app.proof_application_response` tenant-only policies. The shared practice tenant holds
several firms, and since 2122 linked V2 proof commands write these tables, so one firm's
runtime session could read another firm's command identities (job id, command type),
results and proof responses with raw SQL. No endpoint returned them, but every V2 table
carries a firm lock (desktop Codex review of #1104 at e5ba6047).

2123 adds the same restrictive `v2_practice_firm` policy, for `jobguard_runtime` only:

- an identity or a proof response is visible and writable only when its job is visible through
  `app.job`'s practice-firm policy;
- a result has no job id, so it follows its command identity.

Outside the practice tenant `app.job`'s tenant policy already holds, so nothing changes
there. `jobguard_migration` (the definer guards) is not affected. Both tables leave FL-5's
pending list.

The seed test "AUTH-1 2123" checks the owning firm sees every row, another firm sees none and
can't insert one for the job, and that 2123 reruns without change.

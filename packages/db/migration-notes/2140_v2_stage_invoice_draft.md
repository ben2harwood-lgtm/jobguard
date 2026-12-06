# 2140 · V2 stage invoice drafts (K5B-1)

V2-only: the same `DO $v2$` fence as 2139 (database name, practice firm policy), and it returns early when
`app.v2_payment_stage_due` is absent. The checked V2 bootstrap applies 2140 after 2139, so in a plain numeric run it
is a no-op. Practice tenant only. Running it twice changes nothing.

- `app.v2_stage_invoice_draft`: one draft of a deposit or stage invoice, numbered 1, 2, … per stage. The FK to
  `v2_payment_stage_due` means no draft exists without a frozen stage. An AFTER INSERT guard requires the copied
  `amount_pence` and `counted_approval_ids` to equal the frozen row, the next draft number, and no earlier live draft.
- `app.v2_stage_invoice_draft_withdrawal`: one withdrawal per draft, with a reason. A withdrawn draft lets the next one in.
- Both append-only (`reject_immutable_authorization_record`), RLS enabled and forced, runtime policy tenant plus job
  EXISTS (2139's pattern), `SELECT, INSERT` for runtime. No SECURITY DEFINER function.

A draft is a V2 record only. Nothing here touches `customer_invoice`, the ledger, the final account or fees, and
nothing is numbered, posted or sent. Issuing a stage invoice (VAT, numbering, send) is K5B-2.

Renumbered 2064 -> 2071 on 27 Nov (2064 is E1's open-fact firm lock in the V2 migration register), then 2071 -> 2080 on 29 Nov for the K5 train, so it sorts after the frozen stages it needs (now 2071; the schedule 2012 is now 2070).

Firm lock (Q83, edited in place before merge): `app.v2_stage_invoice_draft` and
`app.v2_stage_invoice_draft_withdrawal` also carry the restrictive
`v2_practice_firm` policy (FOR ALL, TO jobguard_runtime, joined to `app.job`),
the same as the other V2 tables, so v2/main's FL guard holds. Rerunning drops
and re-creates the policies.

Renumbered to 2111 on 1 Dec, when K5 landed alone above v2/main's 2106 (V2 migration register).
Renumbered again on 4 Dec 2026 to 2121, above v2/main (2117) and the seed speed-up's 2118; SQL unchanged.
Renumbered 2121 -> 2140 on 6 Dec 2026, above v2/main's 2125 (E1 open facts) and the register's claims; SQL unchanged.

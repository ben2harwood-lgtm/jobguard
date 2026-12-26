# 2360: CW-11c no-VAT quotes (RED money)

This applies to local V2 only. It's a no-op outside jobguard_v2_local, without the v2_practice_firm policy on app.job, or without 2324's `app.v2_invoice_no_vat`, and when it isn't run by the bootstrap's administrator pass. It runs after 2324 (`v2-after`), and running it twice changes nothing.

A builder who has recorded "not VAT-registered" (Q133) now prices quotes with the tax treatment `not_vat_registered` (tax 0). The rest is TypeScript and needs no migration:
- the V2 quote save stamps every line with the job's mode;
- the document's `noVat` mark and the "No VAT" row;
- the final account takes its tax from the accepted quote's lines.

The final account of a no-VAT job therefore has tax 0. 2324 zeroed the final invoice's VAT only after main's total check, so that check would now refuse every no-VAT final invoice. 2360 moves 2324's one no-VAT line to just before the check. The check then compares the net-only invoice with the net-only final account. A mismatch in either direction is still refused (`FINAL_ACCOUNT_TOTAL_MISMATCH`): VAT charged on a no-VAT account, or no VAT on a 20% account.

A registered builder is unchanged, because the moved line acts only when `app.v2_invoice_no_vat` is true.

Rollback: rerun 2324's body change. In practice, restore from a backup (local V2 only).

# 2370 HO-PHOTOS: the customer's handover link shows the chosen photos

V2 only (gated on `jobguard_v2_local`, 2106's `v2_practice_firm` policy and 2296's release table).

- `app.v2_handover_link_photo(token_hash, photo_id)`: one photo of the link's released version, or no row. It opens 2296's one-transaction link scope, finds the photo by id in that version's own "Photos" section, and returns the stored original only when it is the same job's verified site, completion, snag or variation photo (PNG, JPEG or WebP), not invalidated, and its bytes still hash to the sha256 the version listed. It closes the scope before returning. Reads only: no row is written apart from 2296's capped failure log for a bad token.
- Read policies `v2_handover_link_photo_read` on `app.evidence_object`, `app.synthetic_evidence_original` and `app.evidence_invalidation`, `TO jobguard_migration` only (the definer's owner), each admitting only the scoped job through `app.v2_handover_link_scoped`, as 2296 did for the handover tables.
- Execute is revoked from PUBLIC and granted to `jobguard_runtime`.

An unknown, expired or another job's link, a photo not in that version, a changed original and an invalidated photo all give no row, which the app turns into one refusal. A superseded link still shows its own version's photos, as it still shows its own text.
Rehearsal, practice and pilot: the link itself is still LOCAL_V2 + synthetic_demo only (2296's route); this adds no pilot admission.

Outside review (22 Dec): the module guard returns on the database name first and looks up `app.job` with `to_regclass`, so
a database without it never reaches the policy lookup. Refusals share one answer (404 `HANDOVER_LINK_REFUSED`); their
timing is not made equal (a listed photo's bytes are hashed, other refusals return earlier), and nothing here claims it is.

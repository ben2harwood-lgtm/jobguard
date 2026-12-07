K6B (RED) — forwarded merchant files (Q123)

2198 is installed only by tools/v2/bootstrap.mjs, after K6A's 2184. Like 2184 it is
outside the shared migrate() runner: normal environments and the predecessor
purchase-order audit installation never acquire it.

app.v2_inbound_attachment holds one forwarded file per inbound item: its name, the
declared type, size and sha256, and the check result. A kept file also records its
checked media type, page count, the sealed object's key and version, and its wrapped
data key. A refused file records only its reason and keeps no object. The table has
forced RLS: a permissive rule on the bound firm's firm_key and a restrictive
v2_practice_firm joining its inbox item, which carries 2184's firm and job locks.
Runtime has SELECT and INSERT only, and an immutability trigger refuses UPDATE and
DELETE even for the owner.

The same migration adds 2047's restrictive direct job join (v2_practice_firm) to the
five supplier document tables a forwarded file is filed into: supplier_document,
supplier_document_version, supplier_document_intake, supplier_fact_proposal and
supplier_fact_revision. They were waiting in FL-5; firm-lock/pending/FL-5.json keeps
the rest of that slice. Policies are created only when missing; no grants or main
policies change.

Q124 (folded in): K10 counts only ready supplier documents and main has no held-to-ready
rule, so three V2-only trigger routines (each returns at once outside jobguard_v2_local;
owner jobguard_migration; search_path pg_catalog, pg_temp; no PUBLIC or runtime EXECUTE):
- v2_forwarded_revision_firm, BEFORE INSERT on supplier_fact_revision as the inserting
  role: a revision of a forwarded document needs a live member (firm_profile_access) of
  the firm whose inbox filed it, else V2_FORWARDED_DOCUMENT_FIRM (42501).
- v2_forwarded_document_typed, AFTER INSERT, SECURITY DEFINER: a manual_transcription
  revision moves that forwarded document from held (K6B reason) to ready, same transaction.
- v2_forwarded_document_guard, BEFORE UPDATE OR DELETE on supplier_document: refuses every
  other change to a forwarded-mail document, even by the owner (V2_FORWARDED_DOCUMENT_IMMUTABLE).
Other suppliers' documents and main's rules are untouched.

Bytes at rest: packages/storage V2EncryptedFiles seals each file with its own random
AES-256-GCM data key, wrapped by the local key .jobguard/v2/file-key (0600, created by
the launcher, never committed). A missing or loosened key refuses the file; there is
no plaintext fallback.

No existing data is rewritten. Bootstrap reruns keep rows and policies (seed test).
Forward fix: stop the V2 launcher, apply a reviewed successor migration and restart.
Preserve rows for investigation; do not drop the table on rollback. Disable the
feature by leaving JOBGUARD_LOCAL_V2 unset outside the rehearsal.

Proof specification: tools/v2/migration-proofs/2198_v2_inbound_attachment.json.

# 2262 — CL-04: a customer's sign-out always revokes their own live session (RED auth)

Local V2 only: a no-op outside jobguard_v2_local, without the v2_practice_firm policy on app.job,
before 2103's issuer table, or when not run by the bootstrap's administrator pass (the same gate as
2103). Bootstrap applies it after 2238 (so after 2103).

Sign-out was refused whenever the customer link itself was not current (the issuing builder left, a
newer quote, the firm's practice session ended), so the server never revoked the session. The browser
cookie was cleared, but a kept cookie worked again for the rest of its hour once the link was current
again.

Redefines identity.customer_portal_use with 2103's V2 body plus one block just before the link check:
a sign-out on the customer's own live session (not revoked, not expired) revokes it and audits
customer_portal.signed_out, whatever the link's state. Read and redeem are unchanged and still need a
current link. CREATE OR REPLACE keeps main's owner, SECURITY DEFINER, search_path and grants.

Re-running 2103 alone puts back its body; the bootstrap and the Q99 run-twice test re-apply 2262
after it. Forward fix preferred; rollback is re-running 2103.

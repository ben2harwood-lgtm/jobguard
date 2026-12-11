# 2223 — Q74 V2-G6A B1: the Final Check terms event belongs to the firm that accepted (RED firm)

Local V2 only: a no-op outside jobguard_v2_local, without the v2_practice_firm policy on
app.job, or when not run by the bootstrap's administrator pass. Bootstrap applies it after
2222.

Main's 'final_check.terms_accepted' audit event (0735) names only the tenant. The new
definer app.v2_audit_event_record_firm(t, e) reads the terms acceptance row written with
event e and returns 'practice:' || its practice digest, or NULL. app.v2_audit_event_hidden
is 2106's body with only that arm added: the accepting firm reads the event, every other
firm is refused it, and an acceptance with no digest stays hidden from all.

No table, role or grant change beyond the two functions (runtime keeps EXECUTE on
v2_audit_event_hidden only). Forward fix preferred; rollback is re-running 2106's function.

Renumbered 2207 -> 2223 on 9 Dec 2026 after the walk record (2217) landed on v2/main (register next free). SQL bytes unchanged.

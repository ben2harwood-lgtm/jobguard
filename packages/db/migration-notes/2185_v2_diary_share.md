# 2185 · V2 diary notes the customer can see

The checked V2 bootstrap applies 2185 after 2184. The shared runner leaves
databases without the dedicated V2 database name, the firm policy or main's
diary table untouched.

It adds `app.v2_diary_share`: the builder's mark, note by note, that a diary
entry may be offered to the customer. The latest row per entry wins, so a note
can be marked and unmarked. Main's diary tables, routines and screen are
unchanged, and the mark holds no diary text.

Only marked notes from the week are offered when the builder prepares that
week's Friday update, through K3's own line rule (no amounts, one line), and
the builder reviews the draft before it is sent to the local catcher.

Row security is forced; the runtime is confined to its tenant and, through the
job's practice-firm policy, its firm. It can read and insert only, and rows are
immutable. There is no SECURITY DEFINER function. A second run changes nothing.

For a forward fix, add a subsequent V2 migration and keep the rows.

Renumbered 2036 -> 2144 on 6 Dec 2026 (register; base highest 2137, K3 is 2142). Rebuilt on K3 from DV1's own commits only. 2001's restrictive `v2_practice_firm` rule is folded in (as 2047, 2125 and 2142 add it), so a second practice firm sharing the backing tenant reads and writes none of the first firm's marks; the FL-DV1 firm check proves it.
Renumbered 2144 -> 2147 on 6 Dec 2026 after LP11 (2145) landed; K6A holds 2146. SQL bytes unchanged.
Renumbered 2147 -> 2174 on 7 Dec 2026 after E2 (2158/2159) landed on v2/main. SQL bytes unchanged.
Renumbered 2174 -> 2185 on 7 Dec 2026 after K8 (2176) landed on v2/main. SQL bytes unchanged.

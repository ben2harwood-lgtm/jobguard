# 2335 · HO-01 customer handover photos

The V2 bootstrap discovers this migration after 2296. It has no effect outside
`jobguard_v2_local` with the practice firm policy and handover releases.
It adds no table, data backfill or write grant.

The runtime can execute `app.v2_handover_link_photo(text, integer)`. It takes
a token hash and a one-based position. It opens 2296's expiring link scope,
looks up the released version and content hash, then closes the scope. An older
read-only link keeps its own selection. The three V2-only SELECT policies let
the owner read evidence and invalidations for the scoped job during lookup.
The runtime's firm policies stay in force. The receipt audit scope is excluded.

The saved ID and hash must match a still-valid verified photo. The query
checks the matching synthetic original's version, length and SHA-256. For
generated snag photos the repository checks the exact version through the
practice snag store and verifies its length and hash. The customer PNG omits
internal annotations. Stored originals and the saved pack stay unchanged.

Run the HO-01 cases in the full V2 seed suite and the G3 browser journey.
To roll back, revert the web change, revoke runtime execution of the photo
function, drop it, drop the three `v2_handover_photo_read` policies and then
drop `app.v2_handover_photo_scoped(uuid, uuid)`. Leave 2296 intact.

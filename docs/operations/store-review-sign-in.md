# App store reviewer sign-in

Google Play and Apple review an app by signing in to it. Reviewers can't read a mailbox, so both ask for sign-in
details that keep working. Complete Works signs people in with an emailed code, so this gives one address a set code.

**Off by default.** It works only in the pilot, and only while all four settings are present and valid:

| Setting | What it is |
|---|---|
| `JOBGUARD_STORE_REVIEW_EMAIL` | The reviewer's address. It must own one made-up firm and belong to nothing else |
| `JOBGUARD_STORE_REVIEW_CODE` | Eight digits, at least five of them different, not a run such as 12345678 |
| `JOBGUARD_STORE_REVIEW_TENANT_ID` | The made-up firm's key, printed by `invite-store-review-owner` |
| `JOBGUARD_STORE_REVIEW_UNTIL` | When it ends, such as `2027-02-15T00:00:00Z`. More than 60 days ahead is refused: it stays off until the setting is corrected |

A missing or wrong setting turns it off. It never changes anyone else's sign-in.

## What it does and doesn't change

- It changes which code is stored for that one address, and nothing is emailed to it.
- The ordinary limits stay: one request a minute, ten in ten minutes, five tries a code, ten minutes, used once.
  The reviewer presses **Request code** each time, then types the same code.
- A session opens only if the address is an owner of that one firm and belongs to no other. This is checked again on
  every request, and a session that no longer fits is ended.
- The database marks a firm as made up only as the operator creates it with `invite-store-review-owner` (migration
  2400). Any other firm is refused even if every setting matches, so the settings can't open a real builder's firm.
- The set code never counts as proof that someone reads the mailbox (the emergency route refuses it).
- When the time ends, the address gets ordinary emailed codes again. Reaching the
  end time also stops codes already asked for and ends the sessions the set code opened.
- Each time the set code is switched on gets its own record (2400). When `api` or `web` starts with a setting changed or
  emptied, that record ends for good: its codes and sessions don't come back, even if the same settings do.

**Send is real.** The firm is an ordinary pilot firm: if a reviewer types an address and presses Send, a real email goes
to it. Put no real person in the firm, and give its made-up customers addresses ending in `.invalid`.

**Guessing.** At the ordinary limits a stranger who knows the address has roughly a 1 in 250 chance of guessing the code
over a full 60 days. They would see only the made-up firm. Keep the window short, and use a new code for each review.

## Turn it on (needs Ben's own go: it is a server change)

1. Invite the made-up firm with `tools/v2/pilot-operator.mjs invite-store-review-owner`, named `Store review: ...`, using an address Ben can read.
2. Redeem the invitation once with the emailed code, and fill the firm with made-up jobs.
3. Generate the code: `node -e "console.log(require('crypto').randomInt(1e8).toString().padStart(8,'0'))"`. Keep it in
   the server's `.env` and the store's review form only.
4. Fill the four settings in `.env` and recreate `api` and `web`.
5. Sign in with the address and the code, twice, before submitting the app.

Turn it off as soon as the review ends: empty the four settings, recreate `api` and `web` together, and check the code is
refused. Always change both: if one keeps the old settings and starts later, it switches the set code on again.

# App store reviewer sign-in

Google Play and Apple review an app by signing in to it. Reviewers can't read a mailbox, so both ask for sign-in
details that keep working. Complete Works signs people in with an emailed code, so this gives one address a set code.

**Off by default.** It works only in the pilot, and only while all four settings are present and valid:

| Setting | What it is |
|---|---|
| `JOBGUARD_STORE_REVIEW_EMAIL` | The reviewer's address. It must own one made-up firm and nothing else |
| `JOBGUARD_STORE_REVIEW_CODE` | Eight digits, at least five of them different |
| `JOBGUARD_STORE_REVIEW_TENANT_ID` | The made-up firm's key, printed by `invite-first-owner` |
| `JOBGUARD_STORE_REVIEW_UNTIL` | When it ends, such as `2027-02-15T00:00:00Z`. More than 60 days ahead counts as off |

A missing or wrong setting turns it off. It never changes anyone else's sign-in.

## What it does and doesn't change

- It changes which code is stored for that one address, and nothing is emailed to it.
- The ordinary limits stay: one request a minute, ten in ten minutes, five tries a code, ten minutes, used once.
  The reviewer presses **Request code** each time, then types the same code.
- A session opens only if the address is the sole owner of that one firm. Otherwise it is refused.
- The set code never counts as proof that someone reads the mailbox (the emergency route refuses it).
- When the time ends, the address gets ordinary emailed codes again. Sessions already open last up to 24 hours.

The firm is an ordinary pilot firm, so a reviewer can press Send. Put no real person in it.

## Turn it on (needs Ben's own go: it is a server change)

1. Invite the made-up firm with `tools/v2/pilot-operator.mjs invite-first-owner`, using an address Ben can read.
2. Redeem the invitation once with the emailed code, and fill the firm with made-up jobs.
3. Generate the code: `node -e "console.log(require('crypto').randomInt(1e8).toString().padStart(8,'0'))"`. Keep it in
   the server's `.env` and the store's review form only.
4. Fill the four settings in `.env` and recreate `api` and `web`.
5. Sign in with the address and the code, twice, before submitting the app.

Turn it off as soon as the review ends: empty the four settings, recreate `api` and `web`, and check the code is refused.

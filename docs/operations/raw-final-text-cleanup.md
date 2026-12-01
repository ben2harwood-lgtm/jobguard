# rawFinalText practice clean-up

Ben approved it on 30 Nov 2026 at 11:35 UK: "delete the old rawFinalText rows on practice data". RT-FIX-16 stopped storing the recogniser's unedited words (`rawFinalText`). Capture sources saved before that change still hold them in `app.capture_source.acquisition_metadata`. This clean-up removes that one key and nothing else.

- **Practice only.** It refuses any database other than `jobguard_synthetic_demo` or `jobguard_v2_local`.
- **Count and export change nothing.** The export lists source ids and a SHA-256 of each value. It never contains the words.
- **Delete** needs the phrase `delete-practice-raw-final-text`. It runs in one transaction. Inside that transaction it locks the table, lifts the immutability trigger, removes only the key from rows that have it, and turns the trigger back on. If the number of rows changed doesn't match the count, it rolls back.
- It needs the table owner's connection. It can't be undone; the export is the record of what was removed.

Run it against a practice database (a deploy step for Ben):

```bash
pnpm --filter @jobguard/db build
```

```bash
DATABASE_URL=… node tools/ops/raw-final-text-cleanup.mjs --mode count
```

```bash
DATABASE_URL=… node tools/ops/raw-final-text-cleanup.mjs --mode export --out raw-final-text-export.json
```

```bash
DATABASE_URL=… node tools/ops/raw-final-text-cleanup.mjs --mode delete --confirm delete-practice-raw-final-text
```

Tested on a local embedded PostgreSQL in `packages/db/test/raw-final-text-cleanup.integration.test.ts`.

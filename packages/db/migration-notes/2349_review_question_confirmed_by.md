# 2349: review question confirmed by button (CW-02 LATER (b), Ben's review 19 Dec)

Adds one nullable column, `app.proposal_review_question.confirmed_by`. It is `'button'` only when the builder pressed a
confirm button for that question's answer ("Yes, £600 is right", or "Yes, all these prices are right"), and NULL
everywhere else. A CHECK keeps the mark on answered questions only.

Why: a pre-filled bare amount ("You said “six hundred” with no pounds. Is that £600 ...?") is confirmed only by the
button. Until now the server recognised the press by the answer's exact words, so typing "Yes, £600 is right" also
counted. Now `confirmsBareAmount` needs the mark as well as the words, and typing in the answer box clears the mark.

No backfill. No existing row, grant, policy or routine changes. Forward fix: append a migration. Dropping the column
would lose the button marks on saved reviews.

Deploy order: run 2349 before the code that saves review questions. The repository writes `confirmed_by` on every
review save, so code running ahead of the migration would fail every save.

Rows saved before 2349: every answer reads as typed. A bare amount confirmed before 2349 shows as unconfirmed again, and
the builder presses its button once more. This only affects practice data: no real review exists before the 3 Jan pilot.

`app.start_quote_from_review` (0521) rebuilds the saved review without the mark, so, as with 2108's price_basis, the
confirmed content and its hash (`confirmedReviewContent`) leave `confirmedBy` out.

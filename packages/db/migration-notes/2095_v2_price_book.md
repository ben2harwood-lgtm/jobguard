# 2095 · V2 price book

The checked V2 bootstrap applies 2095 after the V2 firm lock (2047, 2059). The
shared runner leaves databases without the dedicated V2 database name and firm
policy untouched.

It adds `app.v2_price_book_rate`, the practice firm's own rates: labour per day
or hour for a trade, an item's fitted price per unit, or a material's cost per
unit with a markup in basis points. Prices are whole pence, net of VAT (the
quote applies its own tax policy), from 1p to a database ceiling of £100,000 a
unit, with a markup of at most 500%. A 0p rate is refused so the book never
prices a line at £0.00. A quote line the builder did not
price takes its unit price from exactly one fitting rate, which must match
the line's trade, the words of its name and its unit (`priceFromBook` in
`@jobguard/core`); a said price always wins and a line no rate fits stays open
as "needs a price".

Each row carries the firm key, and forced row security limits the runtime to its
own tenant **and** firm, because V2 practice firms share one backing tenant, the
same rule 2027 applies to crew records. The runtime can read and insert only.
Rows are immutable: a new price, or taking a rate out of the book (`retired`),
is the next revision of the same rate, and a foreign key keeps every revision in
the first revision's firm.

For a forward fix, add a subsequent V2 migration and keep the rate rows. To
rehearse the preceding branch, keep the existing V2 state for reference and use
fresh state in a separate checkout.

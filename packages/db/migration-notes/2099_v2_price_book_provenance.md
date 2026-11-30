# 2099 · V2 price book provenance

The checked V2 bootstrap applies 2099 after the V2 price book (2095). The shared runner leaves databases without the dedicated V2 database name and firm policy untouched, so the 0009 checks there are unchanged.

It widens two 0009 checks to accept `price_book`:
- `app.quote_line.rate_provenance`
- `app.rate_book_observation.provenance`

A quote line priced from the firm's own book (`priceFromBook`, 2095) then says where its rate came from. Such a line still records its rate observation, tagged `price_book`. No rows change, and nothing is backfilled.

For a forward fix, add a subsequent V2 migration. A narrower check would refuse saved `price_book` lines, so first move them to `entered` with a human's confirmation.

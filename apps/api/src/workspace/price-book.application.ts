import { PracticeAccessError, PriceBookError, PriceBookRepository, priceBookImportCommandV1, priceBookQueryV1, priceBookRateCommandV1,
  type PriceBookEntry, type PriceBookImportCommand, type PriceBookRateCommand } from "@jobguard/db";
import { priceFromBook, type PriceableLine, type PricedLine } from "@jobguard/core";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { priceBookImportCommandV1, priceBookQueryV1, priceBookRateCommandV1, type PriceBookEntry, type PriceBookImportCommand,
  type PriceBookRateCommand };

/** V2-Q92: the signed-in practice firm's price book, and the prices it gives quote lines. V2 only. */
export class PriceBookApplication {
  private readonly access: PracticeAccess;
  private readonly rates: PriceBookRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.rates = new PriceBookRepository(pool);
  }

  async list(query: unknown): Promise<PriceBookEntry[]> {
    const { context } = await this.authorize();
    if (!priceBookQueryV1.safeParse(query).success) throw new PriceBookError("PRICE_BOOK_INVALID");
    return this.rates.list(context);
  }

  /** H1 PB-02: the screen's session check. It authorises the session as list() does, but reads no rates. */
  async confirm(): Promise<true> {
    await this.authorize();
    return true;
  }

  async record(input: PriceBookRateCommand): Promise<PriceBookEntry> {
    const { context } = await this.authorize();
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.rates.record(context, this.sessionId, input);
  }

  /** V2-Q127: the confirmed rows of a price list, added as new rates all at once; a resend of the same import adds nothing. */
  async importRates(input: PriceBookImportCommand): Promise<PriceBookEntry[]> {
    const { context } = await this.authorize();
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.rates.importRates(context, this.sessionId, input);
  }

  /** Prices the lines from the firm's own book: a said price wins, and a line no single rate fits needs a price. */
  async price(lines: readonly PriceableLine[]): Promise<PricedLine[]> {
    const { context } = await this.authorize();
    const book = (await this.rates.list(context)).map(({ rateId, revision, kind, name, trade, unit, pencePerUnit, markupBasisPoints }) =>
      ({ rateId, revision, kind, name, trade, unit, pencePerUnit, markupBasisPoints }));
    return priceFromBook(lines, book);
  }

  private authorize() {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.session();
  }
}

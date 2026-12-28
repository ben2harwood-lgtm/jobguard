import { CustomerImportError, CustomerImportRepository, PracticeAccessError, type CustomerImportResult } from "@jobguard/db";
import { CUSTOMER_IMPORT_MAX_CHARS, customerTypes, type CustomerImportCommand, type CustomerListPreview, type CustomerType } from "@jobguard/core";
import type { Pool } from "pg";
import { z } from "zod";
import { PracticeAccess } from "../practice-access.js";

export { CustomerImportError, type CustomerImportResult };

const previewRequestV1 = z.strictObject({
  version: z.literal("customer-import-preview.v1"),
  text: z.string(),
  type: z.enum(customerTypes).nullable(),
});

/** Q151 / V2-DF-6a: bring the signed-in firm's customers in from a pasted list. V2 only, builder or owner only. */
export class CustomerImportApplication {
  private readonly access: PracticeAccess;
  private readonly customers: CustomerImportRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.customers = new CustomerImportRepository(pool);
  }

  async preview(input: unknown): Promise<CustomerListPreview> {
    const parsed = previewRequestV1.safeParse(input);
    const { context } = await this.authorize();
    if (!parsed.success) throw new CustomerImportError("CUSTOMER_IMPORT_INVALID");
    // An over-long list is the parser's own "too long" answer, so the builder is told to paste fewer rows.
    if (parsed.data.text.length > CUSTOMER_IMPORT_MAX_CHARS) return { ok: false, problem: "too_long" };
    return this.customers.preview(context, this.sessionId!, parsed.data.text, { type: parsed.data.type as CustomerType | null });
  }

  async confirm(input: CustomerImportCommand): Promise<CustomerImportResult> {
    const { context } = await this.authorize();
    return this.customers.confirm(context, this.sessionId!, input);
  }

  async manage(input: unknown) {
    const { context } = await this.authorize();
    const list = z.strictObject({ version: z.literal("unused-import.v1"), action: z.literal("list") });
    if (list.safeParse(input).success) return { customers: await this.customers.unused(context, this.sessionId!) };
    return this.customers.change(context, this.sessionId!, input);
  }

  private async authorize() {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.access.session();
  }
}

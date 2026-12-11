import { SupplierError, SupplierRepository, PracticeAccessError, supplierQueryV1, supplierV1,
  type Supplier, type SupplierCommand } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { supplierQueryV1, supplierV1, type Supplier, type SupplierCommand };

/** Q146 DF-15: the signed-in practice firm's suppliers list. V2 only. */
export class SupplierApplication {
  private readonly access: PracticeAccess;
  private readonly suppliers: SupplierRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.suppliers = new SupplierRepository(pool);
  }

  async list(query: unknown): Promise<Supplier[]> {
    const { context } = await this.authorize();
    if (!supplierQueryV1.safeParse(query).success) throw new SupplierError("SUPPLIER_INVALID");
    return this.suppliers.list(context);
  }

  async record(input: SupplierCommand): Promise<Supplier> {
    const { context } = await this.authorize();
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.suppliers.record(context, this.sessionId, input);
  }

  private authorize() {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.session();
  }
}

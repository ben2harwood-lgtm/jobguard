import { CrewAvailabilityError, CrewAvailabilityRepository, CrewContactError, CrewContactRepository,
  CrewImportRepository, PracticeAccessError, crewAvailabilityQueryV1, crewAvailabilityV1, crewContactQueryV1,
  crewContactV1, type CrewAvailability, type CrewAvailabilityCommand, type CrewContact, type CrewContactCommand,
  type CrewImportResult } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { crewAvailabilityQueryV1, crewAvailabilityV1, crewContactQueryV1, crewContactV1, type CrewAvailability,
  type CrewAvailabilityCommand, type CrewContact, type CrewContactCommand, type CrewImportResult };

/** V2-C3C: the signed-in practice firm's crew records. V2 only. DF-3 adds working days, days off and the import. */
export class CrewContactApplication {
  private readonly access: PracticeAccess;
  private readonly contacts: CrewContactRepository;
  private readonly availability: CrewAvailabilityRepository;
  private readonly imports: CrewImportRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.contacts = new CrewContactRepository(pool);
    this.availability = new CrewAvailabilityRepository(pool);
    this.imports = new CrewImportRepository(pool);
  }

  async list(query: unknown): Promise<CrewContact[]> {
    const { context } = await this.authorize();
    if (!crewContactQueryV1.safeParse(query).success) throw new CrewContactError("CREW_CONTACT_INVALID");
    return this.contacts.list(context);
  }

  async record(input: CrewContactCommand): Promise<CrewContact> {
    const { context } = await this.authorize();
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.contacts.record(context, this.sessionId, input);
  }

  /** DF-3: the current availability of each crew record that has any. */
  async listAvailability(query: unknown): Promise<CrewAvailability[]> {
    const { context } = await this.authorize();
    if (!crewAvailabilityQueryV1.safeParse(query).success) throw new CrewAvailabilityError("CREW_AVAILABILITY_INVALID");
    return this.availability.list(context);
  }

  async recordAvailability(input: CrewAvailabilityCommand): Promise<CrewAvailability> {
    const { context } = await this.authorize();
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.availability.record(context, this.sessionId, input);
  }

  /** DF-3: what an import would add, and which rows it leaves open. Writes nothing. */
  async previewImport(input: unknown): Promise<CrewImportResult> {
    const { context } = await this.authorize();
    return this.imports.preview(context, input);
  }

  async confirmImport(input: unknown): Promise<CrewImportResult> {
    const { context } = await this.authorize();
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.imports.confirm(context, this.sessionId, input);
  }

  private authorize() {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.session();
  }
}


import { Module, Inject, Injectable, UnauthorizedException, type CanActivate, type DynamicModule, type ExecutionContext } from "@nestjs/common";
import { machineRegistrationEnabled } from "@jobguard/config";
import { Pool } from "pg";
import { ApplicationAuthGuard } from "../auth/application-auth.guard.js";
import { createIdentityApplication } from "../auth/identity.application.js";
import type { IdentityApplication } from "../auth/identity.application.js";
import { IDENTITY_APPLICATION } from "../auth/identity-http.js";
import { FakeMachineSecretStore, type MachineFixtureSecrets } from "./fake-secret-store.js";
import { FictionalMachineController, FICTIONAL_MACHINE_CONNECTION } from "./machine.controller.js";
import { FictionalMachineManagement } from "./machine-management.js";
import { FictionalMachineConnection, MACHINE_PATH, PostgresMachineRefusalLog, PostgresMachineStore } from "./machine.js";
export { machineRegistrationEnabled } from "@jobguard/config";

/** Only the exact registered machine route delegates to machine authentication. */
@Injectable()
export class MachineApplicationAuthGuard implements CanActivate {
  private readonly applicationGuard: ApplicationAuthGuard;
  constructor(@Inject(IDENTITY_APPLICATION) application: () => IdentityApplication) {
    this.applicationGuard = new ApplicationAuthGuard(application);
  }
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{ path: string; originalUrl: string; method: string; headers: Record<string, unknown> }>();
    if (request.path !== MACHINE_PATH) return this.applicationGuard.canActivate(context);
    if (!machineRegistrationEnabled(process.env) || request.method !== "POST" || request.originalUrl !== MACHINE_PATH ||
        request.headers.cookie !== undefined || request.headers.authorization !== undefined ||
        typeof request.headers["x-connector-machine"] !== "string")
      throw new UnauthorizedException({ code: "UNAUTHENTICATED" });
    // Controller and connection verify the full signature and persisted authority before staging.
    return true;
  }
}

const MACHINE_POOL = "CONNECTOR_MACHINE_POOL";
const MANAGEMENT_POOL = "CONNECTOR_MACHINE_MANAGEMENT_POOL";
// EP-D6b: refusal notes get their own one-connection pool, so a flood of refused requests queues behind
// itself and never takes a connection a genuine stage needs.
const REFUSAL_POOL = "CONNECTOR_MACHINE_REFUSAL_POOL";
@Module({})
export class MachineModule {
  static register(environment: unknown, fixtures: MachineFixtureSecrets): DynamicModule {
    if (!machineRegistrationEnabled(environment)) return { module: MachineModule };
    const secrets = new FakeMachineSecretStore(fixtures);
    return {
      module: MachineModule,
      controllers: [FictionalMachineController],
      providers: [
        { provide: MACHINE_POOL, useFactory: () => new Pool({ connectionString: process.env.DATABASE_URL, max: 2, options: "-c role=jobguard_machine" }) },
        { provide: MANAGEMENT_POOL, useFactory: () => new Pool({ connectionString: process.env.DATABASE_URL, max: 2 }) },
        { provide: REFUSAL_POOL, useFactory: () => new Pool({ connectionString: process.env.DATABASE_URL, max: 1,
          connectionTimeoutMillis: 1_000, options: "-c role=jobguard_machine -c statement_timeout=2000" }) },
        { provide: "CONNECTOR_MACHINE_POOL_LIFECYCLE", useFactory: (machine: Pool, management: Pool, refusal: Pool) => ({
          async onModuleDestroy() { await Promise.all([machine.end(), management.end(), refusal.end()]); },
        }), inject: [MACHINE_POOL, MANAGEMENT_POOL, REFUSAL_POOL] },
        { provide: FICTIONAL_MACHINE_CONNECTION, useFactory: (pool: Pool, refusal: Pool) => new FictionalMachineConnection(
          new PostgresMachineStore(pool), secrets, Date.now, new PostgresMachineRefusalLog(refusal)), inject: [MACHINE_POOL, REFUSAL_POOL] },
        { provide: FictionalMachineManagement, useFactory: (pool: Pool) => new FictionalMachineManagement(createIdentityApplication(process.env), pool), inject: [MANAGEMENT_POOL] },
      ],
      exports: [FictionalMachineManagement],
    };
  }
}

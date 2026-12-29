// V2-G3 (Q57): release a saved handover version by customer link, and "Acknowledge receipt".
// The builder side has G2's mode and access checks; the customer side has no sign-in, only the token.
import type { Pool } from "pg";
import { JobSourceError, v2FeatureMode } from "@jobguard/core";
import { HandoverReleaseError, HandoverReleaseRepository, PracticeAccessError, practiceMaterialPool, requireV2Features } from "@jobguard/db";
import { PracticeAccess } from "../practice-access.js";

export { HandoverReleaseError, handoverAcknowledgeV1, handoverReleaseCommandV1, type HandoverLinkView, type HandoverRelease,
  type HandoverReleaseCommand } from "@jobguard/db";

/** Rehearsal, or (HO-SEND) the V2 pilot, where the builder emails the link to the job's real saved customer. */
function v2Only() {
  const mode = v2FeatureMode(process.env);
  if (mode === null) throw new JobSourceError("SYNTHETIC_MODE_REQUIRED");
  return mode;
}
const environment = (mode: "rehearsal" | "pilot") => mode === "pilot" ? "pilot_no_charge" as const : "synthetic_demo" as const;

export class HandoverReleaseApplication {
  private readonly access: PracticeAccess;
  constructor(private readonly pool: Pool, private readonly sessionId?: string) { v2Only(); this.access = new PracticeAccess(pool, sessionId); }
  private async open(jobId: string) {
    v2Only();
    // The pilot also needs the database's own pilot marker (2273), like every other pilot-open area.
    const mode = await requireV2Features(this.pool, "open");
    const auth = await this.access.job(jobId);
    return { mode, auth, releases: new HandoverReleaseRepository(practiceMaterialPool(this.pool, auth.digest)) };
  }
  async read(jobId: string) {
    const { mode, auth, releases } = await this.open(jobId);
    return { version: "v2-handover-releases.v1" as const, environment: environment(mode), jobId,
      ...await releases.list(auth.context, jobId), realExternalActions: 0 as const };
  }
  async command(jobId: string, raw: unknown) {
    const { mode, auth, releases } = await this.open(jobId);
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    // HO-SEND: in the pilot a release is only ever made by emailing it (PilotHandoverSendApplication), so no link exists
    // that the customer wasn't sent.
    if (mode === "pilot") throw new HandoverReleaseError("HANDOVER_EMAIL_REQUIRED");
    return releases.release(auth.context, jobId, this.sessionId, raw);
  }
}

/** The no-sign-in side: the token alone opens one release. */
export class HandoverLinkApplication {
  private readonly releases: HandoverReleaseRepository;
  constructor(private readonly pool: Pool) { this.releases = new HandoverReleaseRepository(pool); }
  async open(token: string) { v2Only(); await requireV2Features(this.pool, "open"); return this.releases.open(token); }
  async acknowledge(raw: unknown) { v2Only(); await requireV2Features(this.pool, "open"); return this.releases.acknowledge(raw); }
  async photo(raw: unknown) { v2Only(); await requireV2Features(this.pool, "open"); return this.releases.photo(raw); }
}

const statuses: Record<HandoverReleaseError["code"], number> = { HANDOVER_RELEASE_INVALID_COMMAND: 400, HANDOVER_RELEASE_NOT_FOUND: 404,
  HANDOVER_SITE_NOT_COMPLETE: 409, HANDOVER_NO_RECIPIENT: 409, HANDOVER_RELEASE_COMMAND_CONFLICT: 409, HANDOVER_LINK_REFUSED: 404, HANDOVER_RELEASE_STALE: 409, HANDOVER_EMAIL_REQUIRED: 409,
  HANDOVER_RECIPIENT_CHANGED: 409 };
/** This piece's refusals; null falls back to the job-source mapping. */
export function handoverReleaseFailure(error: unknown): { status: number; body: Record<string, unknown> } | null {
  if (!(error instanceof HandoverReleaseError)) return null;
  const mode = v2FeatureMode(process.env);
  return { status: statuses[error.code], body: { code: error.code, environment: environment(mode ?? "rehearsal") } };
}

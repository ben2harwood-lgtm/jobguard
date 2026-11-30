import type { Pool } from "pg";
import { ProofApplication } from "./proof.application.js";
import { V2ProofApplication } from "./v2-proof.application.js";

/**
 * V2-AUTH-1: the one place that picks the proof application, for the Nest controller and the Next route alike.
 * On the local V2 stack every proof read and write goes through V2's path, which refuses what V2 can't do
 * (V2_PROOF_ACTION_UNAVAILABLE); main's path is used everywhere else.
 */
export const proofApplicationFor = (pool: Pool, sessionId?: string, env: NodeJS.ProcessEnv = process.env) =>
  env.JOBGUARD_LOCAL_V2 === "1" ? new V2ProofApplication(pool, sessionId) : new ProofApplication(pool, sessionId);

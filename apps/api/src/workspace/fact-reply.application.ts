import { v2FeatureMode } from "@jobguard/core";
import { FactReplyError, FactReplyRepository, PracticeAccessError, type FactReplyCommand } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { FactReplyError, factReplyCommandV1, factReplyLinkV1, type FactReplyCommand, type FactReplyReceipt,
  type FactReplyView, type ReplyLinkView } from "@jobguard/db";

// V2 practice only. Builder commands need the signed-in practice session; the
// reply link needs only its token and reaches one question.
export class FactReplyApplication {
  private readonly access: PracticeAccess;
  private readonly replies: FactReplyRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.replies = new FactReplyRepository(pool);
  }

  async read(jobId: string) {
    const { context } = await this.authorize(jobId);
    return this.replies.read(context, jobId);
  }

  async command(jobId: string, command: FactReplyCommand) {
    const { context } = await this.authorize(jobId);
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    // CW-46 run area: in the V2 pilot a reply request would email a link to a real customer, and reply links stay
    // off there (planner, 21 Dec). Refused before anything is written; the builder's own answer (paste) still works.
    if (v2FeatureMode(process.env) === "pilot" && (command as { action?: unknown } | null)?.action === "request") {
      throw new FactReplyError("REPLY_SENDING_OFF");
    }
    return this.replies.command(context, jobId, this.sessionId, command);
  }

  async open(token: string) {
    this.v2Only();
    return this.replies.open(token);
  }

  async receive(token: string, input: unknown) {
    this.v2Only();
    return this.replies.receive(token, input);
  }

  private v2Only() {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") {
      throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    }
  }

  // The builder's own reads and answers: rehearsal and the V2 pilot. The customer's link (open, receive) stays
  // rehearsal only.
  private authorize(jobId: string) {
    if (v2FeatureMode(process.env) === null) throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.job(jobId);
  }
}

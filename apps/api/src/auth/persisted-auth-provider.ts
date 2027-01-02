import type { PoolClient } from "pg";
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { EnterpriseIdentityRepository, IdentityRepository } from "@jobguard/db";
import { AuthError, roles, type ActiveMembership, type AuthPrincipal, type AuthProvider, type ChallengeRequest, type Role, type VerificationResult } from "./auth-provider.js";
import { challengeRequestV1, verifyCodeV1 } from "./auth-schemas.js";
import { FixtureIdentityEmail } from "./identity-email.js";
import type { IdentityEmailSender } from "./pilot-identity-email.js";
import { STORE_REVIEW_TOKEN_PREFIX, type StoreReviewSignIn } from "./store-review-sign-in.js";

export class PersistedAuthProvider implements AuthProvider {
  // Nest and Next both compose this provider. Binding belongs here so every consumer,
  // including the ordinary identity principal bridge, sees the same session authority.
  private readonly enterpriseIdentity: EnterpriseIdentityRepository;
  constructor(
    readonly repository: IdentityRepository,
    private readonly secret: string,
    private readonly emailAdapter: IdentityEmailSender = new FixtureIdentityEmail(),
    private readonly environment = "synthetic_demo",
    private readonly now: () => number = Date.now,
    private readonly makeCode: () => string = () => randomInt(100_000_000).toString().padStart(8, "0"),
    private readonly storeReview?: StoreReviewSignIn,
  ) {
    if (secret.length < 32) throw new Error("Identity code key is missing");
    this.enterpriseIdentity = new EnterpriseIdentityRepository(repository.pool);
  }
  assertRecipient(email:string):void { this.emailAdapter.assertRecipient(email,this.environment); }
  digest(value: string): string { return createHmac("sha256", this.secret).update(value).digest("hex"); }
  /** 2400: this process's one switching-on of the set code. The same settings find the open one again; no settings, or
   * changed ones, end it for good. Asked once per process, so an older process can never open it again. */
  private reviewStart: Promise<string | undefined> | undefined;
  startStoreReview(): Promise<string | undefined> {
    if (this.environment !== "pilot_no_charge") return Promise.resolve(undefined);
    return this.reviewStart ??= this.repository.pool.query<{ id: string | null }>("SELECT identity.v2_store_review_start($1,$2) id",
      this.storeReview ? [this.digest(`store-review:${this.storeReview.settings}`), this.storeReview.tenantId] : [null, null])
      .then(result => result.rows[0]?.id ?? undefined)
      .catch((error: unknown) => { this.reviewStart = undefined; throw error; });
  }
  // Keyed by the switching-on, and stored in the challenge's digest and the session's token.
  private reviewMark(activation: string): string { return `${STORE_REVIEW_TOKEN_PREFIX}${this.digest(`store-review:${activation}`).slice(0,24)}`; }
  private async openReview(email: string, purpose: string): Promise<{ review: StoreReviewSignIn; activation: string } | undefined> {
    const review = this.storeReview;
    if (purpose !== "signin" || !review?.isReviewer(email) || !review.isOpen(this.now())) return undefined;
    const activation = await this.startStoreReview();
    return activation && (await this.reviewState(this.repository.pool, review, activation)).live ? { review, activation } : undefined;
  }
  private async reviewState(client: Pick<PoolClient, "query">, review: StoreReviewSignIn, activation: string | undefined): Promise<{ made_up: boolean; live: boolean }> {
    return (await client.query<{ made_up: boolean; live: boolean }>("SELECT made_up,live FROM identity.v2_store_review_state($1,$2)", [review.tenantId, activation ?? null])).rows[0]!;
  }
  private codeDigest(id: string, code: string, activation?: string): string { return this.digest(activation ? `${id}:${this.reviewMark(activation)}:${code}` : `${id}:${code}`); }
  async requestCode(raw: ChallengeRequest): Promise<{ accepted: true; fixtureCode?: string }> {
    const input = challengeRequestV1.parse(raw), email = input.email.trim().toLowerCase().normalize("NFC");
    this.assertRecipient(email);
    // Normally answered as the process started; asked again here if the database wasn't up then.
    await this.startStoreReview().catch(() => undefined);
    // An app store reviewer can't read a mailbox: their one address gets its set code, and nothing is emailed.
    const open = await this.openReview(email, input.purpose);
    const id = randomUUID(), code = open?.review.code ?? this.makeCode();
    const stored = await this.repository.transaction(async client => {
      // Serialize the backstop across processes before the existing IP/email locks.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["identity-request-global"]);
      const ipDigest = this.digest(`ip:${input.ip}`);
      await this.repository.lock(client, email, ipDigest);
      const time = this.now(), since = new Date(time - 600_000);
      const latest = await this.repository.latest(client, email, input.purpose);
      const count = (await client.query<{ count: number }>("SELECT count(*)::int count FROM identity.request_window WHERE ip_digest=$1 AND requested_at>$2", [ipDigest, since])).rows[0]!.count;
      const emailCount = (await client.query<{ count: number }>("SELECT count(*)::int count FROM identity.challenge WHERE email=$1 AND requested_at>$2", [email, since])).rows[0]!.count;
      const globalCount = (await client.query<{ count: number }>("SELECT count(*)::int count FROM identity.request_window WHERE requested_at>$1", [since])).rows[0]!.count;
      // Pilot (2275): the per-address limits also count requests that stored nothing, so a repeat request is limited
      // the same way whether or not the address is known; the limit never says who has an account.
      const pilot = this.environment === "pilot_no_charge", addressDigest = this.digest(`pilot-code-request:${email}`);
      const quiet = pilot ? (await client.query<{ latest: Date | null; count: number }>(`SELECT max(requested_at) FILTER (WHERE purpose=$2) latest,
        count(*) FILTER (WHERE requested_at>$3)::int count FROM identity.v2_pilot_code_request WHERE email_digest=$1`, [addressDigest, input.purpose, since])).rows[0]!
        : { latest: null, count: 0 };
      if ((latest && time - latest.requested_at.getTime() < 60_000) || (quiet.latest && time - quiet.latest.getTime() < 60_000)
        || count >= 10 || emailCount >= 10 || quiet.count >= 10 || globalCount >= 100) throw new AuthError("RATE_LIMITED");
      await client.query("INSERT INTO identity.request_window VALUES($1,$2)", [ipDigest, new Date(time)]);
      if (pilot) await client.query("INSERT INTO identity.v2_pilot_code_request VALUES($1,$2,$3)", [addressDigest, input.purpose, new Date(time)]);
      // Pilot (2275): a code goes only to a known user signing in or an open invitation's own address. Anything else
      // is answered exactly like a sent code, but nothing is stored or sent, so no one can make JobGuard email a stranger.
      if (this.environment === "pilot_no_charge" && !(await client.query<{ ok: boolean }>("SELECT identity.v2_pilot_code_allowed($1,$2,$3) AS ok",
        [email, input.purpose, input.invitationId ?? null])).rows[0]!.ok) return false;
      await client.query(`INSERT INTO identity.challenge(id,email,purpose,invitation_id,digest,requested_at,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [id,email,input.purpose,input.invitationId ?? null,this.codeDigest(id,code,open?.activation),new Date(time),new Date(time+600_000)]);
      await client.query("INSERT INTO identity.security_event(id,event_type,subject_id) VALUES($1,'challenge.requested',$2)", [randomUUID(), id]);
      return true;
    });
    // A reviewer's challenge stays 'pending': no delivery happened, so none is recorded.
    if (!stored || open) return { accepted: true };
    // Delivery happens only after commit; pending/unknown never implies successful delivery.
    try {
      await this.emailAdapter.deliver({version:"identity-email.v1",category:"identity_challenge",challengeId:id,email,code,environment:this.environment});
      // The catcher delivered it (demo), or the provider accepted it (pilot; 2274 adds that state, pilot only).
      await this.repository.pool.query("UPDATE identity.challenge SET delivery_state=$2 WHERE id=$1", [id, this.environment === "synthetic_demo" ? "fixture_delivered" : "provider_accepted"]);
    } catch {
      await this.repository.pool.query("UPDATE identity.challenge SET delivery_state='outcome_unknown' WHERE id=$1", [id]);
      throw new AuthError("DELIVERY_UNAVAILABLE");
    }
    return { accepted: true, ...(this.environment === "synthetic_demo" ? { fixtureCode: code } : {}) };
  }
  async verifyCode(emailInput: string, purpose: ChallengeRequest["purpose"], code: string, invitationId?: string, previousSessionToken?: string): Promise<VerificationResult> {
    const input = verifyCodeV1.parse({ email: emailInput, purpose, code, ...(invitationId ? { invitationId } : {}) });
    const email = input.email.trim().toLowerCase().normalize("NFC");
    this.assertRecipient(email);
    // Failure counters must commit: return a typed failure from the transaction, throw afterwards.
    const refusals: { connectionId: string; code: string }[] = [];
    const open = await this.openReview(email, purpose);
    const result = await this.repository.transaction(async client => {
      await this.repository.lock(client, email);
      const c = await this.repository.latest(client, email, purpose);
      if (!c || c.consumed_at || c.expires_at.getTime() <= this.now() || c.attempts >= 5) return undefined;
      await client.query("UPDATE identity.challenge SET attempts=attempts+1 WHERE id=$1", [c.id]);
      const valid = timingSafeEqual(Buffer.from(c.digest, "hex"), Buffer.from(this.codeDigest(c.id, code, open?.activation), "hex"));
      if (!valid || (c.invitation_id ?? undefined) !== invitationId) return undefined;
      if (purpose === "invitation") {
        const gate = (await client.query<{ allowed: boolean; connection_id: string | null }>("SELECT * FROM identity.sso_invitation_accept_allowed($1)", [invitationId])).rows[0];
        if (gate?.allowed !== true || (gate.connection_id !== null && !this.isConnectionId(gate.connection_id))) {
          await client.query("UPDATE identity.challenge SET consumed_at=$2 WHERE id=$1", [c.id,new Date(this.now())]);
          refusals.push({connectionId:this.isConnectionId(gate?.connection_id)?gate.connection_id:"identity",code:"SSO_REQUIRED_INVITE_CLOSED"});
          return undefined;
        }
      }
      await client.query("UPDATE identity.challenge SET consumed_at=$2,verified=true WHERE id=$1", [c.id,new Date(this.now())]);
      const userId = (await client.query<{ user_id: string | null }>("SELECT identity.provision_verified_challenge($1) user_id", [c.id])).rows[0]!.user_id;
      if (!userId) return undefined;
      const gate = (await client.query<{ allowed: boolean; connections: string[] }>("SELECT * FROM identity.sso_code_signin_allowed($1)", [userId])).rows[0];
      if (gate?.allowed !== true || !Array.isArray(gate.connections) || !gate.connections.every(connectionId=>this.isConnectionId(connectionId))) {
        const targets = Array.isArray(gate?.connections)?gate.connections.filter(connectionId=>this.isConnectionId(connectionId)):[];
        for (const connectionId of targets.length?targets:["identity"]) refusals.push({connectionId,code:"SSO_REQUIRED_CODE_SIGNIN"});
        return undefined;
      }
      if (purpose === "invitation" && previousSessionToken) {
        const previous = (await client.query<{user_id:string}>("SELECT user_id FROM identity.session WHERE token_digest=$1", [this.digest(`session:${previousSessionToken}`)])).rows[0];
        if (previous && previous.user_id !== userId) await this.revokeSessionInTransaction(client, previousSessionToken);
      }
      const sessionToken = `${open ? `${this.reviewMark(open.activation)}-` : ""}${randomBytes(32).toString("base64url")}`, expires = Math.min(this.now()+86_400_000, open?.review.until ?? Infinity);
      const csrfToken = randomBytes(24).toString("base64url"), sessionId=randomUUID();
      await client.query("INSERT INTO identity.session(id,user_id,token_digest,csrf_token,expires_at,environment) VALUES($1,$2,$3,$4,$5,$6)", [sessionId,userId,this.digest(`session:${sessionToken}`),csrfToken,new Date(expires),this.environment]);
      // The reviewer's address opens its one made-up firm or nothing. Checked on the new session, before it is returned.
      if (this.storeReview?.isReviewer(email)) {
        if (!await this.reviewAdmits(client, this.storeReview, userId, sessionId, open?.activation)) {
          await this.revokeSessionInTransaction(client, sessionToken);
          return undefined;
        }
      }
      await client.query("INSERT INTO identity.security_event(id,event_type,subject_id) VALUES($1,'session.issued',$2)", [randomUUID(),sessionId]);
      return { sessionToken, csrfToken };
    });
    const invalidCode = new AuthError("INVALID_CODE");
    for (const refusal of refusals) {
      try { await this.enterpriseIdentity.refusal(refusal.connectionId,refusal.code); }
      catch (error) {
        // Preserve the server error without allowing refusal auditing to disclose the tenant's gate.
        Object.defineProperty(invalidCode,"cause",{value:error,configurable:true});
      }
    }
    if (!result) throw invalidCode;
    return result;
  }
  private async revokeSessionInTransaction(client: PoolClient, sessionToken: string): Promise<void> {
    const revoked = await client.query<{id:string}>("UPDATE identity.session SET revoked_at=clock_timestamp() WHERE token_digest=$1 AND revoked_at IS NULL RETURNING id", [this.digest(`session:${sessionToken}`)]);
    for (const row of revoked.rows) {
      await client.query("INSERT INTO identity.security_event(id,event_type,subject_id) VALUES($1,'session.revoked',$2)", [randomUUID(),row.id]);
    }
  }
  /** One firm only, marked as made up in the database, and for a set code its switching-on must still be the open one. */
  private async reviewAdmits(client: Pick<PoolClient, "query">, review: StoreReviewSignIn, userId: string, sessionId: string, activation?: string): Promise<boolean> {
    if (!review.admits((await client.query<{ tenant_id: string; role: string }>("SELECT tenant_id,role FROM identity.sso_session_memberships($1,$2)", [userId,sessionId])).rows)) return false;
    const state = await this.reviewState(client, review, activation);
    return state.made_up && (activation === undefined || state.live);
  }
  async revokeSession(sessionToken: string): Promise<void> {
    await this.repository.transaction(client => this.revokeSessionInTransaction(client, sessionToken));
  }
  async authenticate(sessionToken: string): Promise<AuthPrincipal | undefined> {
    const row = (await this.repository.pool.query<{id:string;user_id:string;csrf_token:string}>("SELECT id,user_id,csrf_token FROM identity.session WHERE token_digest=$1 AND revoked_at IS NULL AND expires_at>$2 AND environment=$3", [this.digest(`session:${sessionToken}`),new Date(this.now()),this.environment])).rows[0];
    if (!row || (await this.enterpriseIdentity.sessionScope(row.id))?.revoked) return undefined;
    // A session a set code opened is checked again on every request: same switching-on, still open, still that one firm only.
    if (sessionToken.startsWith(STORE_REVIEW_TOKEN_PREFIX)) {
      const review = this.storeReview, activation = review?.isOpen(this.now()) ? await this.startStoreReview() : undefined;
      if (!review || !activation || !sessionToken.startsWith(`${this.reviewMark(activation)}-`)
        || !await this.reviewAdmits(this.repository.pool, review, row.user_id, row.id, activation)) {
        await this.revokeSession(sessionToken);
        return undefined;
      }
    }
    return Object.defineProperty({sessionId:row.id,identityUserId:row.user_id,csrfToken:row.csrf_token}, "sessionCredential", {value:this.digest(`session:${sessionToken}`)});
  }
  async memberships(principal: AuthPrincipal): Promise<(ActiveMembership & { name: string })[]> {
    const scope = await this.enterpriseIdentity.sessionScope(principal.sessionId);
    if (scope?.revoked) return [];
    return (await this.repository.memberships(principal.identityUserId, principal.sessionId)).filter(row => roles.includes(row.role as Role)
      && (!scope || (row.tenant_id === scope.tenantId && row.id === scope.membershipId)))
      .map(row => ({id:row.id,identityUserId:row.identity_user_id,tenantId:row.tenant_id,role:row.role as Role,email:row.email,name:row.name}));
  }
  async findMembership(principal: AuthPrincipal, tenantId: string): Promise<ActiveMembership | undefined> {
    const membership = (await this.memberships(principal)).find(row => row.tenantId===tenantId);
    if (!membership) {
      const scope = await this.enterpriseIdentity.sessionScope(principal.sessionId);
      if (scope) await this.enterpriseIdentity.refusal(scope.connectionId ?? "identity", "TENANT_FORBIDDEN");
      else {
        const connectionId = (await this.repository.pool.query<{connection_id:string|null}>("SELECT identity.sso_required_refusal_target($1,$2) connection_id",[principal.identityUserId,tenantId])).rows[0]?.connection_id;
        if (this.isConnectionId(connectionId)) await this.enterpriseIdentity.refusal(connectionId,"SSO_REQUIRED");
      }
    }
    return membership;
  }
  private isConnectionId(value:unknown):value is string {
    return typeof value==="string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
  }
  async recordInvitationRefusal(connectionId:unknown):Promise<void> {
    await this.enterpriseIdentity.refusal(this.isConnectionId(connectionId)?connectionId:"identity","SSO_REQUIRED_INVITE_CLOSED");
  }
  /** Mailbox proof only: the latest signin challenge is consumed; no verified latch, provisioning or session. */
  async proveEmergencyMailbox(emailInput:string,code:string):Promise<string|undefined> {
    const input=verifyCodeV1.parse({email:emailInput,purpose:"signin",code}),email=input.email.trim().toLowerCase().normalize("NFC");
    this.assertRecipient(email);
    // A store review code is set in advance, so it proves nothing about who reads the mailbox.
    if(this.storeReview?.isReviewer(email))return undefined;
    return this.repository.transaction(async client=>{
      await this.repository.lock(client,email);
      const c=await this.repository.latest(client,email,"signin");
      if(!c || c.consumed_at || c.expires_at.getTime()<=this.now() || c.attempts>=5)return undefined;
      await client.query("UPDATE identity.challenge SET attempts=attempts+1 WHERE id=$1",[c.id]);
      if(!timingSafeEqual(Buffer.from(c.digest,"hex"),Buffer.from(this.digest(`${c.id}:${code}`),"hex")))return undefined;
      await client.query("UPDATE identity.challenge SET consumed_at=$2 WHERE id=$1",[c.id,new Date(this.now())]);
      return (await client.query<{user_id:string}>("SELECT user_id FROM identity.user_email WHERE email=$1",[email])).rows[0]?.user_id;
    });
  }
}

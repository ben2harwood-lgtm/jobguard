import { customerQuoteActions } from "./customer-quote.js";
import { customerVariationActions } from "./customer-variation.js";
import { customerActions, customerToken } from "./customer-signin.js";
import { Inject, Injectable, Optional, UnauthorizedException, ForbiddenException, type CanActivate, type ExecutionContext } from "@nestjs/common";
import { IDENTITY_APPLICATION, cookieToken, identityStatus, type IdentityHttpRequest } from "./identity-http.js";
import type { IdentityApplication } from "./identity.application.js";
import { syntheticSessionAllowed } from "./synthetic-session.js";
import { LINKED_PRACTICE_PAIR, type LinkedPracticePairCheck } from "./linked-practice-pair.js";
import { v2PilotMode, v2PilotRouteAllowed } from "./v2-pilot-routes.js";
const COMPANY_PATHS=new Set(["GET /subscriptions/current","POST /subscriptions/commands","POST /privacy-rehearsal/commands","POST /privacy-rehearsal/read","POST /small-builder-demo/trial"]);
/** Fail closed before any Nest controller, including when Next is bypassed. */
@Injectable()
export class ApplicationAuthGuard implements CanActivate {
  constructor(@Inject(IDENTITY_APPLICATION) private readonly application:()=>IdentityApplication,
    @Optional() @Inject(LINKED_PRACTICE_PAIR) private readonly linkedPair?:LinkedPracticePairCheck) {}
  async canActivate(context:ExecutionContext):Promise<boolean> {
    const request=context.switchToHttp().getRequest<IdentityHttpRequest & {path:string;method?:string}>();
    if(request.headers["x-connector-machine"] !== undefined) throw new UnauthorizedException({code:"UNAUTHENTICATED"});
    if(request.method==="POST" && (request.path==="/customer-portal/messages" || [...customerActions,...customerQuoteActions,...customerVariationActions,"stages","stage-acknowledge"].some(action=>request.path===`/customer-portal/${action}`)))return true;
    if(customerToken(request)!==undefined)throw new UnauthorizedException({code:"UNAUTHENTICATED"});
    if(request.path==="/healthz" || request.path.startsWith("/auth/"))return true;
    // MON-2A subscriptions, M0-13c privacy, DEMO-J5 trial reports and CH-9 exact GET value paths use the company bridge
    // before the practice shortcut. All other money paths retain their existing refusal.
    if(COMPANY_PATHS.has(`${request.method??""} ${request.path}`) || (request.method==="GET" && (request.path==="/value" || /^\/jobs\/[a-f0-9-]{36}\/value\/v3$/iu.test(request.path)) && cookieToken(request))){
      try {
        await this.application().context({sessionToken:cookieToken(request),requestedTenantId:request.body?.requested_tenant_id,tenantHeader:request.headers["x-tenant-id"],csrfToken:request.headers["x-csrf-token"],origin:request.headers.origin??(request.method==="GET"?this.application().allowedOrigin:undefined)});
      }catch(error){const {code}=identityStatus(error);if(code==="TENANT_FORBIDDEN"||code==="ORIGIN_FORBIDDEN")throw new ForbiddenException({code});throw new UnauthorizedException({code:"UNAUTHENTICATED"});}
      return true;
    }
    const syntheticCookie=request.headers.cookie?.split(";").map(part=>part.trim()).find(part=>part.startsWith("jg_session="))?.slice(11);
    if(syntheticSessionAllowed(syntheticCookie,process.env.JOBGUARD_ENV)){
      // V2-PAIR-1: in the local V2 stack Next forwards /api/v2-backend/* to these controllers, and the API can be
      // called directly, so a linked practice session needs its exact browser pairing here too. app.module
      // provides the check; without it, fail closed.
      if(process.env.JOBGUARD_LOCAL_V2==="1"){
        // Rule 21 on V2: every practice save needs the configured browser origin, here as on the web.
        const reads=request.method===undefined||request.method==="GET"||request.method==="HEAD";
        if(!reads&&(!process.env.AUTH_ALLOWED_ORIGIN||request.headers.origin!==process.env.AUTH_ALLOWED_ORIGIN))throw new ForbiddenException({code:"ORIGIN_FORBIDDEN"});
        if(!this.linkedPair)throw new UnauthorizedException({code:"UNAUTHENTICATED"});
        try{await this.linkedPair(request.headers.cookie,syntheticCookie!);}
        catch{throw new UnauthorizedException({code:"UNAUTHENTICATED"});}
      }
      return true;
    }
    try {
      await this.application().context({sessionToken:cookieToken(request),requestedTenantId:request.body?.requested_tenant_id,tenantHeader:request.headers["x-tenant-id"],csrfToken:request.headers["x-csrf-token"],origin:request.headers.origin});
    }catch(error){const {code}=identityStatus(error);if(code==="TENANT_FORBIDDEN"||code==="ORIGIN_FORBIDDEN")throw new ForbiddenException({code});throw new UnauthorizedException({code:"UNAUTHENTICATED"});}
    // MON-3 independently rechecks the current synthetic company owner/session in SQL.
    if(/^\/jobs\/[^/]+\/(?:trial|quotes\/activation)$/u.test(request.path)&&process.env.JOBGUARD_ENV==="synthetic_demo")return true;
    // P4: on the no-charge pilot server a verified real session reaches only the listed V2 routes.
    if(v2PilotMode(process.env)&&v2PilotRouteAllowed(request.method,request.path))return true;
    // Existing commercial modules are synthetic projections: never run them as a real principal.
    throw new ForbiddenException({code:"SYNTHETIC_WORKFLOW_ONLY"});
  }
}

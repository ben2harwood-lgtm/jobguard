import { sourceFixtureUrl } from "../source-fixture-url.js";
import { readFile, readdir } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@nestjs/common";
import { syntheticSessionAllowed } from "./synthetic-session.js";
import { FixtureIdentityEmail } from "./identity-email.js";
import { ApplicationAuthGuard } from "./application-auth.guard.js";
import { identityCookieOptions, identityStatus } from "./identity-http.js";
import { IdentityApplication, createIdentityApplication, identityRequestV1, identityVerifyV1 } from "./identity.application.js";
import { parseIdentityEnvironment } from "@jobguard/config";
import { PracticeAccessError } from "@jobguard/db";

describe("M0-6L route, cookie and server composition boundaries",()=>{
 it("LATER-SAFETY-66 clears the Nest session cookie only after successful sign-out",async()=>{
  const {IdentityController}=await import("./identity.controller.js");
  const signout=vi.fn(async()=>({version:"identity-signed-out.v1"}));
  const controller=new IdentityController(()=>({signout}) as unknown as IdentityApplication),cookie=vi.fn();
  const request={headers:{cookie:"jobguard_session=fixture-token",origin:"https://jobguard.invalid","x-csrf-token":"fixture-csrf"}};
  await controller.signout(request,{cookie});
  expect(signout).toHaveBeenCalledWith({sessionToken:"fixture-token",origin:"https://jobguard.invalid",csrfToken:"fixture-csrf"});
  expect(cookie).toHaveBeenCalledWith("jobguard_session","",{...identityCookieOptions,maxAge:0});
  cookie.mockClear();signout.mockRejectedValueOnce(new Error("storage unavailable"));
  await expect(controller.signout(request,{cookie})).rejects.toMatchObject({status:503});
  expect(cookie).not.toHaveBeenCalled();
 });
 it("LATER-SAFETY-66 clears the Next cookie with Max-Age=0 and preserves its attributes",async()=>{
  const {runInNewContext}=await import("node:vm");
  const {transpileModule,ModuleKind}=await import("typescript");
  const signout=vi.fn(async()=>({version:"identity-signed-out.v1"})),set=vi.fn();
  const credentials={sessionToken:"fixture-token",csrfToken:"fixture-csrf",origin:"https://jobguard.invalid"};
  const adapters:Record<string,unknown>={"next/server":{NextResponse:{json:()=>({cookies:{set}})}},"@jobguard/api/identity":{identityCookieOptions,identityStatus},"../../../lib/identity-server":{identityApplication:()=>({signout}),identityCredentials:async()=>credentials}};
  const exports:Record<string,any>={};
  runInNewContext(transpileModule(await readFile(new URL("../../../web/app/api/auth/signout/route.ts",import.meta.url),"utf8"),{compilerOptions:{module:ModuleKind.CommonJS}}).outputText,{exports,require:(id:string)=>adapters[id]});
  await exports.POST({});
  expect(signout).toHaveBeenCalledWith(credentials);
  expect(set).toHaveBeenCalledWith("jobguard_session","",{...identityCookieOptions,maxAge:0});
 });
 it("keeps identity credentials separate with single-use Worker connections",async()=>{
  const environment={JOBGUARD_ENV:"synthetic_demo",IDENTITY_DATABASE_URL:"postgresql://jobguard_identity:fictional@db.invalid/jobguard_synthetic_demo",AUTH_CODE_SECRET:"fictional".repeat(8),AUTH_ALLOWED_ORIGIN:"https://jobguard.invalid"};
  const worker=createIdentityApplication(environment,{max:1,maxUses:1});
  const node=createIdentityApplication(environment);
  try {
   expect(worker.provider.repository.pool.options).toMatchObject({connectionString:environment.IDENTITY_DATABASE_URL,max:1,maxUses:1});
   expect(node.provider.repository.pool.options.max).toBe(4);
   expect(()=>createIdentityApplication({...environment,IDENTITY_DATABASE_URL:environment.IDENTITY_DATABASE_URL.replace("jobguard_identity","jobguard_runtime")},{max:1,maxUses:1})).toThrow("separate jobguard_identity");
  } finally { await Promise.all([worker.provider.repository.pool.end(),node.provider.repository.pool.end()]); }
 });

 it("blocks every real recipient and every non-synthetic email route pending D04",async()=>{
  const adapter=new FixtureIdentityEmail();
  for(const mode of ["synthetic_demo","pilot_no_charge","production"])expect(()=>adapter.assertRecipient("person@example.com",mode)).toThrow("D04");
  for(const mode of ["pilot_no_charge","production",""])expect(()=>adapter.assertRecipient("person@practice.invalid",mode)).toThrow("D04");
  await expect(adapter.deliver({version:"identity-email.v1",category:"identity_challenge",environment:"synthetic_demo",challengeId:"10000000-0000-4000-8000-000000000001",email:"person@practice.invalid",code:"12345678"})).resolves.toEqual({environment:"synthetic_demo",externalActions:0});
  await expect(adapter.deliver({version:"identity-email.v1",category:"quote",environment:"synthetic_demo",challengeId:"10000000-0000-4000-8000-000000000001",email:"person@practice.invalid",code:"12345678"})).rejects.toThrow();
 });
 it("accepts neither elevated signup roles nor a business credential; cookies stay Secure on HTTP too",()=>{
  expect(identityCookieOptions).toMatchObject({secure:true,httpOnly:true,sameSite:"strict",path:"/"});
  expect(()=>identityRequestV1.parse({version:"identity-request.v1",email:"builder@practice.invalid",purpose:"signup",role:"admin"})).toThrow();
  expect(()=>identityVerifyV1.parse({version:"identity-verify.v1",email:"builder@practice.invalid",purpose:"signup",code:"12345678",requested_tenant_id:"10000000-0000-4000-8000-000000000001"})).toThrow();
  expect(()=>parseIdentityEnvironment({JOBGUARD_ENV:"synthetic_demo",IDENTITY_DATABASE_URL:"postgresql://jobguard_runtime:fixture@localhost/jobguard",AUTH_CODE_SECRET:"a".repeat(32),AUTH_ALLOWED_ORIGIN:"https://jobguard.invalid"})).toThrow();
  expect(identityStatus(new Error("a sensitive provider response"))).toEqual({code:"IDENTITY_UNAVAILABLE",status:503});
 });
 it("registers the Nest guard and refuses synthetic cookies in every other mode",async()=>{
  const module=await readFile(sourceFixtureUrl("../app.module.ts", import.meta.url),"utf8");expect(module).toContain("{provide:APP_GUARD,useClass:machineRegistrationEnabled(process.env)?MachineApplicationAuthGuard:ApplicationAuthGuard}");
  const guard=new ApplicationAuthGuard(()=>{throw new Error("identity configuration unavailable");});
  const request={path:"/jobs/capture",headers:{cookie:"jg_session=b690f3c7-0d23-4c83-bca2-5f60ce9a0f19"}};
  const context={switchToHttp:()=>({getRequest:()=>request})} as ExecutionContext;
  expect(syntheticSessionAllowed("b690f3c7-0d23-4c83-bca2-5f60ce9a0f19","synthetic_demo")).toBe(true);
  for(const mode of ["pilot_no_charge","production",undefined])expect(syntheticSessionAllowed("b690f3c7-0d23-4c83-bca2-5f60ce9a0f19",mode)).toBe(false);
  const saved=process.env.JOBGUARD_ENV;
  try {
   for(const mode of ["pilot_no_charge","production",""]){process.env.JOBGUARD_ENV=mode;await expect(guard.canActivate(context)).rejects.toMatchObject({status:401});}
   process.env.JOBGUARD_ENV="synthetic_demo";expect(await guard.canActivate(context)).toBe(true);
   request.headers.cookie="";await expect(guard.canActivate(context)).rejects.toMatchObject({status:401});
  }finally{if(saved===undefined)delete process.env.JOBGUARD_ENV;else process.env.JOBGUARD_ENV=saved;}
 });
 it("registers ApplicationAuthGuard when machine registration is not enabled",async()=>{
  const saved=process.env.JOBGUARD_CONNECTOR_MACHINE;
  delete process.env.JOBGUARD_CONNECTOR_MACHINE;
  try {
   const {APP_GUARD}=await import("@nestjs/core");
   const {AppModule}=await import("../app.module.js");
   const providers=Reflect.getMetadata("providers",AppModule) as Array<{provide?:unknown;useClass?:unknown}>;
   expect(providers.filter(provider=>provider.provide===APP_GUARD)).toEqual([{provide:APP_GUARD,useClass:ApplicationAuthGuard}]);
  }finally{if(saved===undefined)delete process.env.JOBGUARD_CONNECTOR_MACHINE;else process.env.JOBGUARD_CONNECTOR_MACHINE=saved;}
 });
 it("keeps practice mode guards ahead of cookies, pools and authenticated workspace work",async()=>{
  const {runInNewContext}=await import("node:vm");
  const {transpileModule,ModuleKind}=await import("typescript");
  const pool=vi.fn(), authenticate=vi.fn(), workspace=vi.fn(), identity=vi.fn(), cookie=vi.fn(async()=>({get:()=>({value:"b690f3c7-0d23-4c83-bca2-5f60ce9a0f19"})}));
  const adapters:Record<string,unknown>={"server-only":{},"next/headers":{cookies:cookie},"next/server":{NextResponse:{json:Response.json}},"@jobguard/db":{authenticatePracticeSession:authenticate,PracticeAccessError},"@jobguard/api/workspace":{createWorkspaceApplication:workspace},"pg":{Pool:pool}};
  const environment:Record<string,string|undefined>={DATABASE_URL:"postgresql://fixture.invalid/synthetic"};
  // CW-46: the real practice-mode check, reading this test's environment (as the loaded modules do).
  const {practiceModeOpen}=await import(/* the web source, loaded by URL so it stays outside this package's build */ new URL("../../../web/app/lib/practice-mode.ts", import.meta.url).href);
  adapters["./practice-mode"]=adapters["../../lib/practice-mode"]={practiceModeOpen:()=>practiceModeOpen(environment)};
  const load=async(path:string,imports:Record<string,unknown>=adapters)=>{
   const exports:Record<string,any>={};
   const js=transpileModule(await readFile(sourceFixtureUrl(`../../../web/app/${path}`, import.meta.url),"utf8"),{compilerOptions:{module:ModuleKind.CommonJS}}).outputText;
   runInNewContext(js,{exports,require:(id:string)=>{if(!(id in imports))throw new Error(`Unexpected practice import: ${id}`);return imports[id]},Response,process:{env:environment}});
   return exports;
  };
  // Load the real linked entry and identity dependency: import-time effects must
  // remain visible to the same cookie/pool spies as the original guard check.
  const identityApi={...(await import("@jobguard/api/identity")),createIdentityApplication:identity};
  const identityServer=await load("lib/identity-server.ts",{...adapters,"@jobguard/api/identity":identityApi});
  const linked=await load("lib/linked-practice-entry.ts",{
   ...adapters,"node:crypto":await import("node:crypto"),"zod":await import("zod"),
   "@jobguard/api/identity":identityApi,"./identity-server":identityServer,
  });
  adapters["./linked-practice-entry"]=linked;
  adapters["../../lib/linked-practice-entry"]=linked;
  const synthetic=await load("lib/synthetic-server.ts");
  adapters["./synthetic-server"]=synthetic;
  adapters["../../lib/synthetic-server"]=synthetic;
  const requestWorkspace=await load("lib/workspace-server.ts");
  // The page-session binding helper (pure hashing) loads under the same spies.
  adapters["../../lib/page-session"]=await load("lib/page-session.ts",{...adapters,"node:crypto":await import("node:crypto")});
  const session=await load("api/session/route.ts");
  // Shape checks grant no authority. Actual adapters refuse this well-formed bearer in every non-practice mode.
  expect(synthetic.hasSyntheticSession("b690f3c7-0d23-4c83-bca2-5f60ce9a0f19")).toBe(true);
  for(const token of [undefined,"","not-a-session"])expect(synthetic.hasSyntheticSession(token)).toBe(false);
  for(const mode of ["pilot_no_charge","production",undefined,""]){
   environment.JOBGUARD_ENV=mode;
   expect(()=>synthetic.syntheticPool()).toThrow("Synthetic workflow is unavailable");
   await expect(synthetic.syntheticWorkspace()).rejects.toMatchObject({code:"UNAUTHENTICATED"});
   await expect(requestWorkspace.workspaceApplication()).rejects.toMatchObject({code:"UNAUTHENTICATED"});
   const response=await session.GET();
   expect(response.status).toBe(401);
   expect(await response.json()).toEqual({code:"UNAUTHENTICATED"});
   expect(cookie).not.toHaveBeenCalled();
   expect(pool).not.toHaveBeenCalled();
   expect(authenticate).not.toHaveBeenCalled();
   expect(workspace).not.toHaveBeenCalled();
   expect(identity).not.toHaveBeenCalled();
  }
 });
 it("confines real identity context construction to the authenticated principal bridge",async()=>{
  const files=await readdir(sourceFixtureUrl(".", import.meta.url));
  const callers=[];
  for(const file of files.filter(f=>f.endsWith(".ts")&&!f.endsWith(".test.ts"))) {
   const source=await readFile(sourceFixtureUrl(file, import.meta.url),"utf8");
   expect(source).not.toMatch(/from\s+["'](?:next-auth|@auth\/)/u);
   if(/verifiedTenantContextFromMembership\s*\(/u.test(source)||/as\s+VerifiedTenantContext/u.test(source)||/effective_tenant_id\s*[:=]/u.test(source))callers.push(file);
  }
  expect(callers).toEqual(["principal-bridge.ts"]);
  const web=sourceFixtureUrl("../../../web/app/lib/", import.meta.url);
  for(const file of ["identity-server.ts","synthetic-server.ts","workspace-server.ts"]){const source=await readFile(new URL(file,web),"utf8");expect(source).not.toMatch(/verifiedTenantContextFromMembership|as\s+VerifiedTenantContext/u);if(file!=="identity-server.ts")expect(source).toMatch(/if\s*\(\s*!practiceModeOpen\(\)\s*\)\s*throw/u);}
  // CW-46: the mode check moved to practice-mode.ts (rehearsal, or the V2 pilot); it still reads the deployment mode itself.
  const mode=await readFile(new URL("practice-mode.ts",web),"utf8");expect(mode).toContain('env.JOBGUARD_ENV === "synthetic_demo"');expect(mode).toContain('v2FeatureMode(env) === "pilot"');
 });
 it("keeps Auth.js adapter-only and MemoryAuthProvider construction test-only across the applications",async()=>{
  for(const root of [sourceFixtureUrl("../", import.meta.url),sourceFixtureUrl("../../../web/app/", import.meta.url)]) {
   for(const file of (await readdir(root,{recursive:true})).filter(name=>/\.tsx?$/u.test(name)&&!name.endsWith(".test.ts"))) {
    const source=await readFile(new URL(file,root),"utf8");
    if(/^[\s]*["']use client/u.test(source))expect(source,file).not.toMatch(/@jobguard\/api\/identity|@jobguard\/db/u);
    expect(source, file).not.toMatch(/new\s+MemoryAuthProvider\s*\(/u);
    if(!(root.pathname.endsWith("/apps/api/src/")&&file==="auth/authjs-adapter.ts"))expect(source,file).not.toMatch(/(?:from|import|require)\s*(?:\(\s*)?["'](?:next-auth|@auth\/)/u);
   }
  }
 });

});

import "reflect-metadata";
import { expect, it, vi } from "vitest";
import { HttpException, type ExecutionContext } from "@nestjs/common";
import { CustomerQuoteApplication, customerQuoteHttp, customerView } from "./customer-quote.js";
import { CustomerQuoteAuthGuard, CustomerQuoteController } from "./customer-quote.controller.js";
import { CustomerSigninApplication, CustomerRefused } from "./customer-signin.js";
import type { CustomerRequest } from "./customer-auth.guard.js";
import type { IdentityApplication } from "./identity.application.js";
const routeIdentity=vi.hoisted(()=>({current:undefined as unknown}));
vi.mock("../../../web/app/lib/identity-server",()=>({identityApplication:()=>routeIdentity.current}));
const job="10000000-0000-4000-8000-000000000001", tenant="20000000-0000-4000-8000-000000000002", customer="30000000-0000-4000-8000-000000000003";
const origin="https://fixture.invalid",headers={origin,cookie:`jobguard_customer=${tenant}.${job}.${customer}.${"a".repeat(43)}`};
const read={version:"customer-quote-read.v1",jobId:job};
const command={version:"customer-quote-acceptance.v1",commandId:job,jobId:job,expectedJobRevision:1,target:{kind:"quote",id:job,revision:1,hash:"a".repeat(64)}};
function fixture(environment="synthetic_demo") {
 const query=vi.fn().mockResolvedValue({rows:[{result:{version:"customer-session.v1",jobId:job}}]});
 const identity={allowedOrigin:origin,provider:{digest:(x:string)=>`hmac:${x}`,repository:{pool:{query}}}} as unknown as IdentityApplication;
 return {query,identity,app:new CustomerQuoteApplication(identity,environment)};
}
const req=(body:unknown,h:Record<string,string>=headers)=>new Request(`${origin}/api/customer-portal/quote`,{method:"POST",headers:{...h,"Content-Type":"application/json"},body:JSON.stringify(body)});
it.each(["quote","quote-accept"] as const)("%s reuses the session resolver and passes only its scoped HMAC and strict command to SQL",async action=>{
 const f=fixture(),body=action==="quote"?read:command;await f.app.run(action,body,{headers});
 expect(f.query).toHaveBeenCalledTimes(2);
 expect(f.query.mock.calls[0]![0]).toContain("customer_portal_use");
 expect(f.query.mock.calls[1]![1]).toEqual([tenant,job,customer,`hmac:customer-session:${headers.cookie.split("=")[1]}`,JSON.stringify(body)]);
});
it.each(["quote","quote-accept"] as const)("%s refuses schema, foreign job, missing cookie, production and origin overrides before quote access",async action=>{
 const body=action==="quote"?read:command;
 for(const [b,h,mode] of [[{...body,tenantId:tenant},headers,"synthetic_demo"],[{...body,jobId:customer},headers,"synthetic_demo"],[body,{origin,cookie:"jobguard_session=builder"},"synthetic_demo"],[body,headers,"production"],[body,{...headers,origin:"https://foreign.invalid"},"synthetic_demo"],[body,{...headers,"x-tenant-id":tenant},"synthetic_demo"]] as const){
 const f=fixture(mode);await expect(f.app.run(action,b,{headers:h})).rejects.toBeInstanceOf(CustomerRefused);expect(f.query).not.toHaveBeenCalled();
 }
});
it.each(["quote","quote-accept"] as const)("Nest guard and Next %s expose identical closed/expired-session and changed-target refusals",async action=>{
 for(const failAt of [1,2]){
  const f=fixture();f.query.mockImplementation(async()=>{if(f.query.mock.calls.length===failAt)throw {code:"42501",message:"private session or target state"};return {rows:[{result:{jobId:job}}]};});
  const body=action==="quote"?read:command;
  const next=await customerQuoteHttp(()=>f.app,action,req(body));expect(next.status).toBe(401);expect(await next.json()).toEqual({code:"CUSTOMER_REFUSED"});expect(next.headers.get("cache-control")).toBe("no-store");
  f.query.mockClear();
  const q={headers,path:`/customer-portal/${action}`,body} as unknown as CustomerRequest,reply={setHeader:vi.fn()};
  const error=await (async()=>{
   await new CustomerQuoteAuthGuard(()=>new CustomerSigninApplication(f.identity,"synthetic_demo")).canActivate({switchToHttp:()=>({getRequest:()=>q,getResponse:()=>reply})} as ExecutionContext);
   // The application rechecks authority at the command boundary; force that check or target check to fail.
   f.query.mockClear();
   return new CustomerQuoteController(()=>f.app)[action==="quote"?"quote":"accept"](body,q,reply);
  })().catch(e=>e);
  expect(q.body).toEqual(body);expect(error).toBeInstanceOf(HttpException);expect((error as HttpException).getStatus()).toBe(401);expect((error as HttpException).getResponse()).toEqual({code:"CUSTOMER_REFUSED"});
 }
});
it("outages and malformed JSON are redacted without credentials",async()=>{
 const unavailable=()=>{throw new Error("private database configuration");};
 const result=await customerQuoteHttp(unavailable,"quote",req(read));expect(result.status).toBe(503);expect(await result.json()).toEqual({code:"CUSTOMER_UNAVAILABLE"});
 const f=fixture();const bad=await customerQuoteHttp(()=>f.app,"quote-accept",new Request(`${origin}/api/customer-portal/quote-accept`,{method:"POST",headers,body:"{"}));expect(bad.status).toBe(401);expect(f.query).not.toHaveBeenCalled();
});

it.each(["quote","quote-accept"] as const)("production Next %s route uses the shared refusal boundary",async action=>{
 const f=fixture();f.query.mockRejectedValue({code:"42501"});routeIdentity.current=f.identity;
 const previous=process.env.JOBGUARD_ENV;process.env.JOBGUARD_ENV="synthetic_demo";
 try {
  const {fileURLToPath}=await import("node:url");
  const route=await import(fileURLToPath(new URL(`../../../web/app/api/customer-portal/${action}/route.ts`,import.meta.url)));
  const response=await route.POST(req(action==="quote"?read:command));
  expect(response.status).toBe(401);expect(await response.json()).toEqual({code:"CUSTOMER_REFUSED"});expect(response.headers.get("cache-control")).toBe("no-store");
 }finally{if(previous===undefined)delete process.env.JOBGUARD_ENV;else process.env.JOBGUARD_ENV=previous;}
});

it("the quote adapter reuses the unchanged guard, restores the command body and stamps only verified scope",async()=>{
 const f=fixture(),q={headers,body:command};
 await new CustomerQuoteAuthGuard(()=>new CustomerSigninApplication(f.identity,"synthetic_demo")).canActivate({switchToHttp:()=>({getRequest:()=>q,getResponse:()=>({setHeader:vi.fn()})})} as ExecutionContext);
 expect(q.body).toBe(command);expect(Object.getOwnPropertyDescriptor(q,"customerScope")).toMatchObject({writable:false,configurable:false});
 expect(f.query).toHaveBeenCalledOnce();
});
it("#1132 review: the customer's quote response carries a one-total room's total and none of its line prices", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const party = { name: "Fictional", address: ["1 Pretend Row"], email: "customer@example.invalid" };
  const document = { schemaVersion: "quote-document.v1", documentVersion: 1, reference: "Q-1", quoteRevisionId: id(1), currency: "GBP", issuer: party, customer: party,
    lines: [{ scopeItemId: id(10), description: "Tile the floor", quantity: "1", unit: "item", netPence: 12345 }, { scopeItemId: id(11), description: "Fit taps", quantity: "1", unit: "item", netPence: 6789 }],
    exclusions: [], qualifications: [], subtotalPence: 19134, discountPence: 0, netPence: 19134, taxPence: 3827, totalPence: 22961,
    sections: [{ name: "Bathroom", mode: "room_total", scopeItemIds: [id(10), id(11)] }] };
  const sent = customerView({ version: "customer-quote-view.v1", jobId: job, quote: { id: id(2), revision: 1, hash: "a".repeat(64), document } }) as { quote: { hash: string; document: { sections: Array<{ totalPence: number }> } } };
  expect(JSON.stringify(sent)).not.toContain("12345");
  expect(JSON.stringify(sent)).not.toContain("6789");
  expect(sent.quote.document.sections[0]!.totalPence).toBe(19134);
  expect(sent.quote.hash).toBe("a".repeat(64));
  expect(customerView({ version: "customer-quote-view.v1", jobId: job, quote: null })).toEqual({ version: "customer-quote-view.v1", jobId: job, quote: null });
});
it("#1132 review: the customer handler is the only code that calls the customer quote definer, so its raw rows are never passed on elsewhere", async () => {
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { join, relative } = await import("node:path");
  const root = join(__dirname, "../../../..");
  const callers: string[] = [];
  const walk = (dir: string) => { for (const name of readdirSync(dir)) {
    if (["node_modules", "dist", ".next", "migrations", "e2e", ".git", ".jobguard"].includes(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.(ts|tsx|mjs|js)$/u.test(name) && !/\.test\.|\.spec\./u.test(name) && readFileSync(path, "utf8").includes("customer_portal_quote")) callers.push(relative(root, path));
  } };
  for (const top of ["apps", "packages", "tools"]) walk(join(root, top));
  // Q99's parity helper only names the routine, to compare main's migration text with 2103's; it never calls it.
  expect(readFileSync(join(root, "tools/v2/test/main-routines.mjs"), "utf8")).not.toMatch(/\.query\(|SELECT\s+identity\.customer_portal_quote/u);
  expect(callers).toEqual(["apps/api/src/auth/customer-quote.ts", "tools/v2/test/main-routines.mjs"]);
  expect(readFileSync(join(root, "apps/api/src/auth/customer-quote.ts"), "utf8")).toMatch(/return customerView\(\(await this\.identity\.provider\.repository\.pool\.query/u);
});
it("CW-31: in the pilot the quote read also carries the job title and acceptance time; acceptance and practice never call it", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  try {
    const f = fixture("pilot_no_charge");
    f.query.mockImplementation(async (sql: string) => ({ rows: [{ result: sql.includes("v2_pilot_customer_quote_facts") ? { jobTitle: "Kitchen refit", acceptedAt: null } : { jobId: job, quote: null } }] }));
    await expect(f.app.run("quote", read, { headers })).resolves.toEqual({ jobId: job, quote: null, pilot: { jobTitle: "Kitchen refit", acceptedAt: null } });
    expect(f.query.mock.calls[1]).toEqual(["SELECT identity.v2_pilot_customer_quote_facts($1,$2,$3,$4) result", [tenant, job, customer, `hmac:customer-session:${headers.cookie.split("=")[1]}`]]);
    const practice = fixture();
    await practice.app.run("quote", read, { headers });
    expect(practice.query.mock.calls.some(([sql]) => String(sql).includes("facts"))).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});

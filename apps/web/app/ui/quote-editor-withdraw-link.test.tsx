// H1 CL-05: the V2 quote screen can withdraw a customer link, also after a reload (the quote was already sent).
import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QuoteEditor } from "./quote-editor";

vi.hoisted(() => { process.env.NEXT_PUBLIC_JOBGUARD_V2_QUOTE_PROMPTS = "1"; });

const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: any[] = [], effects: (() => void)[] = [];
  return {
    
    reset() { cursor = 0; slots.length = 0; effects.length = 0; },
    render() { cursor = 0; },
    effects() { while (effects.length) effects.shift()!(); },
    useState(initial: any) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value: any) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useRef(initial: unknown) { return slots[cursor++] ??= { current: initial }; },
    useMemo(fn: () => unknown) { return fn(); },
    useEffect(fn: () => void, deps: unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old || !deps.every((value, i) => Object.is(value, old[i]))) { slots[index] = deps; effects.push(fn); }
    },
  };
});
vi.mock("react", async original => ({ ...await original<typeof React>(), useContext: () => 0, ...hooks }));
type Node = React.ReactElement<Record<string, any>>;
function all(tree: React.ReactNode, match: (node: Node) => boolean): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(child => all(child, match));
  if (!React.isValidElement<Record<string, any>>(tree)) return [];
  return [...(match(tree) ? [tree] : []), ...all(tree.props.children, match)];
}
function text(tree: React.ReactNode): string {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (React.isValidElement<Record<string, any>>(tree)) return text(tree.props.children);
  return typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
}


const jobId = "11111111-1111-4111-8111-111111111112";
const props = {jobId, source: [], questions: [], back() {}, beforeProof: <p>Before proof</p>, proofStage: <button>Saved proof controls</button>, finalAccount: <button>Invoice controls</button>, practiceTools: null};
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
let delivery: any, accepted: any, preview: any, activation: any, withdrawn: () => unknown;
const response = (value: unknown) => ({ok:true, json:async()=>value});
function render(id=jobId, extra: Partial<React.ComponentProps<typeof QuoteEditor>> = {}) { hooks.render(); const tree=QuoteEditor({...props,jobId:id,...extra}); hooks.effects(); return tree; }
function button(tree: React.ReactNode, name: string) { return all(tree,n=>n.type==="button"&&text(n)===name)[0]!; }
beforeEach(()=>{
 hooks.reset(); vi.stubGlobal("React",React); vi.stubGlobal("window",new EventTarget()); vi.stubGlobal("document",new EventTarget());
 delivery={documentId:"new-document",reference:"Q-0042",documentVersion:3,status:"simulated_delivery",acceptedDocumentReferences:{}};
 accepted=null;activation=null;withdrawn=()=>response({version:"shadow-guide-customer-links-revoked.v1",revoked:1});
 preview={view:{...delivery,contentHash:"hash"},document:{reference:"Q-0042",documentVersion:3}};
 vi.stubGlobal("fetch",vi.fn(async(url:string,init?:RequestInit)=>{
  if(url.endsWith("/parties"))return response({current:{customer:{name:"Fictional"}},currentIds:{bindingId:null}});
  if(url.endsWith("/quotes"))return response({version:1,environment:"synthetic_demo",jobId,scope:[],draft:{id:jobId,revision:1,currentRevisionId:jobId},revisions:[{id:jobId,revision:1,previousRevisionId:null,netPence:0,taxPence:0,totalPence:0,issuable:true,blockers:[],lines:[]}]});
  if(url.endsWith("/activation"))return response({version:1,environment:"synthetic_demo",jobId,jobStatus:activation?"live":"quoting",jobRevision:1,activation,effects:{activations:0,capSnapshots:0,simulatedObligations:0,settlements:0,platformJournals:0,realExternalActions:0}});
  if(url.endsWith("/preview"))return response(preview);
  if(url.endsWith("/delivery"))return response(init?.method==="POST"?{...delivery,status:"simulated_delivery"}:delivery);
  if(url.endsWith("/acceptance"))return response({activeAcceptance:accepted,events:[],effects:{platformObligations:0,settlements:0,recoveryFees:0}});
  if(url.endsWith("/shadow-demo/customer-link")&&init?.method==="DELETE")return withdrawn();
  return {ok:false};
 }));
});
afterEach(()=>vi.unstubAllGlobals());
const deletes=()=>vi.mocked(fetch).mock.calls.filter(([url,init])=>String(url).endsWith("/shadow-demo/customer-link")&&init?.method==="DELETE");
const status=()=>all(render(),n=>n.props.role==="status").map(text).join(" ");
it("offers Withdraw on a sent quote after a reload, sends one DELETE per press and says the link stopped",async()=>{
 render();await settle();
 const withdraw=button(render(),"Withdraw customer link");expect(withdraw).toBeDefined();expect(withdraw.props.disabled).toBe(false);
 await withdraw.props.onClick();await settle();
 expect(deletes()).toHaveLength(1);
 expect(status()).toContain("Customer link withdrawn. The link and any customer signed in with it stop working now.");
});
it("says so when no link was live, and asks to try again when the withdrawal fails, without retrying",async()=>{
 withdrawn=()=>response({version:"shadow-guide-customer-links-revoked.v1",revoked:0});
 render();await settle();await button(render(),"Withdraw customer link").props.onClick();await settle();
 expect(status()).toContain("No customer link was live. Nothing to withdraw.");
 withdrawn=()=>({ok:false,json:async()=>({code:"FORBIDDEN"})});
 await button(render(),"Withdraw customer link").props.onClick();await settle();
 expect(deletes()).toHaveLength(2);
 expect(status()).toContain("The customer link could not be withdrawn. Try again.");
});
it("hides Withdraw before the quote is sent and on a read-only screen",async()=>{
 delivery={...delivery,status:"previewed"};render();await settle();
 expect(button(render(),"Withdraw customer link")).toBeUndefined();
 hooks.reset();delivery={...delivery,status:"simulated_delivery"};render(jobId,{readOnly:true});await settle();
 expect(button(render(jobId,{readOnly:true}),"Withdraw customer link")).toBeUndefined();
});

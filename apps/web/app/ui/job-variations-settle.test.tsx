import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JobVariations, SETTLE_MS } from "./job-variations";
import { JOB_SAVED_EVENT } from "./job-page-fetch";
vi.mock("@jobguard/api/variation-contracts", () => import("../../../api/src/variation/contracts.js"));
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: { value?: unknown; current?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | undefined }[] = [];
  const effects: (() => void)[] = [];
  return {
    reset() { for (const slot of slots) slot?.cleanup?.(); cursor = 0; slots.length = 0; effects.length = 0; },
    render() { cursor = 0; },
    effects() { while (effects.length) effects.shift()!(); },
    useState(initial: unknown) {
      const index = cursor++;
      slots[index] ??= { value: initial };
      return [slots[index]!.value, (value: unknown) => { slots[index]!.value = typeof value === "function" ? (value as (old: unknown) => unknown)(slots[index]!.value) : value; }];
    },
    useRef(initial: unknown) { return slots[cursor++] ??= { current: initial }; },
    useCallback(fn: unknown, deps: readonly unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old?.deps || !deps.every((v, i) => Object.is(v, old.deps![i]))) slots[index] = { value: fn, deps };
      return slots[index]!.value;
    },
    useEffect(fn: () => (() => void) | void, deps: readonly unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old?.deps || !deps.every((v, i) => Object.is(v, old.deps![i]))) {
        slots[index] = { deps };
        effects.push(() => { old?.cleanup?.(); slots[index]!.cleanup = fn() || undefined; });
      }
    },
  };
});
vi.mock("react", async importOriginal => ({ ...await importOriginal<typeof React>(), ...hooks }));

const focus=vi.fn();
beforeEach(()=>{vi.stubGlobal("React",React);vi.stubGlobal("window",new EventTarget());vi.stubGlobal("document",{getElementById:(id:string)=>({focus:()=>focus(id)})});focus.mockClear();});
afterEach(()=>{hooks.reset();vi.unstubAllGlobals();});

// Demo walk 23 Dec: a double tap on Save landed on Reject, which had moved under the finger; and a wrong price was only
// explained at the bottom of the whole list.
const id=(n:number)=>`19000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const jobId=id(1),extra=id(2);
const price=(n:number,pence:number)=>({id:id(10+n),revision:n,description:"Fit a rail",quantity:"1",unit:"item",unitRatePence:pence,signedDeltaPence:pence,contentHash:"hash",source:"synthetic://builder-entered",actor:"Fixture builder",approved:false,rejected:false});
const workspace=(revisions:unknown[],current:string)=>({version:1,environment:"synthetic_demo",jobId,baselinePence:20000,capPence:0,parentScopeItemId:id(4),approvedAdditionsPence:0,approvedOmissionsPence:0,pendingExtrasPence:0,keepsSaidWords:true,variations:[{id:extra,description:"Fit a rail",scopeItemId:id(5),existingScopeItemId:null,lineageParentScopeItemId:null,captureText:"Fit a rail",state:"priced",currentRevisionId:current,revisions}]});
type Element=React.ReactElement<Record<string,unknown>>;
function nodes(node:React.ReactNode):Element[]{
 if(Array.isArray(node))return node.flatMap(nodes);
 if(!React.isValidElement<Record<string,unknown>>(node))return [];
 return [node,...nodes(node.props.children as React.ReactNode)];
}
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
const render=()=>{hooks.render();const tree=JobVariations({jobId,designed:true,legacyPricing:false});hooks.effects();return tree;};
const button=(tree:React.ReactNode,label:string)=>nodes(tree).find(n=>n.type==="button"&&n.props.children===label);
const press=(tree:React.ReactNode,label:string)=>(button(tree,label)!.props.onClick as ()=>void)();
const field=(tree:React.ReactNode,label:string)=>nodes(tree).find(n=>n.type==="input"&&n.props["aria-label"]===label)!;
const type=(tree:React.ReactNode,label:string,value:string)=>(field(tree,label).props.onChange as (e:unknown)=>void)({target:{value}});
const alerts=(tree:React.ReactNode)=>nodes(tree).filter(n=>n.props.role==="alert").map(n=>n.props.children);
async function open(){
 const posts:Record<string,unknown>[]=[];
 vi.stubGlobal("fetch",vi.fn().mockImplementation(async(url:string,init?:{method?:string;body?:string})=>{
  if(init?.method==="POST")posts.push(JSON.parse(init.body!));
  const saved=posts.length?workspace([price(1,12500),price(2,15000)],id(12)):workspace([price(1,12500)],id(11));
  return{ok:true,json:async()=>url.endsWith("/final-check")?{state:"completed",items:[]}:saved};
 }));
 render();await tick();return posts;
}
const settled=()=>new Promise<void>(resolve=>setTimeout(resolve,SETTLE_MS+20));

it("after a save, Approve and Reject wait before they can be pressed, so a double tap on Save decides nothing",async()=>{
 const posts=await open();
 press(render(),"Change price");type(render(),"New price Fit a rail","150.00");
 press(render(),"Save new proposed revision");await tick();await tick();
 let tree=render();
 expect(button(tree,"Save new proposed revision")).toBeUndefined();
 expect(button(tree,"Approve this price")!.props.disabled).toBe(true);
 expect(button(tree,"Reject revision")!.props.disabled).toBe(true);
 await settled();tree=render();
 expect(button(tree,"Approve this price")!.props.disabled).toBe(false);
 expect(button(tree,"Reject revision")!.props.disabled).toBe(false);
 expect(posts.map(p=>p.action)).toEqual(["revise"]);
});
it("Reject asks once and saves nothing until the answer is yes",async()=>{
 const posts=await open();
 press(render(),"Reject revision");let tree=render();
 expect(button(tree,"Approve this price")).toBeUndefined();
 expect(button(tree,"Yes, reject it")!.props.disabled).toBe(true);
 await settled();press(render(),"Keep it");tree=render();
 expect(button(tree,"Reject revision")).toBeDefined();expect(posts).toEqual([]);
 press(tree,"Reject revision");render();await settled();press(render(),"Yes, reject it");await tick();
 expect(posts).toMatchObject([{action:"reject",variationId:extra,revisionId:id(11)}]);
});
it("a wrong price is explained beside its own box, with the cursor back in it",async()=>{
 const posts=await open();
 press(render(),"Change price");type(render(),"New price Fit a rail","abc");
 press(render(),"Save new proposed revision");await settled();let tree=render();
 expect(alerts(tree)).toEqual(["Nothing was saved. Enter pounds and pence, for example 150.00."]);
 expect(field(tree,"New price Fit a rail").props["aria-invalid"]).toBe(true);
 expect(field(tree,"Variation price (£, optional)").props["aria-invalid"]).toBeUndefined();
 expect(focus).toHaveBeenCalledWith(`variation-price-${extra}`);
 type(tree,"New price Fit a rail","15");tree=render();expect(alerts(tree)).toEqual([]);
 const words=nodes(tree).find(n=>n.type==="input"&&!n.props["aria-label"])!;(words.props.onChange as (e:unknown)=>void)({target:{value:"Skip"}});
 type(render(),"Variation price (£, optional)","-20");press(render(),"Add extra");await settled();tree=render();
 expect(alerts(tree)).toEqual(["Nothing was saved. Enter pounds and pence, for example 125.00. To take money off, choose Omission and enter the amount without a minus."]);
 expect(posts).toEqual([]);
});
it("when a refresh changes what the buttons decide, they wait again and an open rejection closes",async()=>{
 const posts=await open();
 press(render(),"Reject revision");render();await settled();render();
 // The price was changed somewhere else while the question was open.
 vi.stubGlobal("fetch",vi.fn().mockImplementation(async(url:string)=>({ok:true,json:async()=>url.endsWith("/final-check")?{state:"completed",items:[]}:workspace([price(1,12500),price(2,15000)],id(12))})));
 const refresh=async()=>{window.dispatchEvent(new CustomEvent(JOB_SAVED_EVENT,{detail:{jobId}}));await tick();await tick();return render();};
 let tree=await refresh();
 expect(button(tree,"Yes, reject it")).toBeUndefined();
 expect(button(tree,"Approve this price")!.props.disabled).toBe(true);
 await settled();expect(button(render(),"Approve this price")!.props.disabled).toBe(false);
 // The same prices read again leave the buttons alone.
 tree=await refresh();expect(button(tree,"Approve this price")!.props.disabled).toBe(false);
 expect(posts).toEqual([]);
});
it("an omission is never saved without its amount, because a later price would be added instead of taken off",async()=>{
 const posts=await open();
 const change=(type:string,label:string|undefined,value:string)=>{const found=nodes(render()).find(n=>n.type===type&&n.props["aria-label"]===label)!;(found.props.onChange as (e:unknown)=>void)({target:{value}});};
 change("input",undefined,"Leave out the shelf");change("select",undefined,"omission");
 for(const amount of ["","0"]){
  type(render(),"Variation price (£, optional)",amount);press(render(),"Add extra");await settled();
  expect(alerts(render())).toEqual(["Nothing was saved. Enter how much this omission takes off, for example 125.00."]);
 }
 expect(posts).toEqual([]);
 type(render(),"Variation price (£, optional)","150.00");press(render(),"Add extra");await tick();
 expect(posts).toMatchObject([{action:"propose",price:{unitRatePence:15000,direction:"omission"}}]);
});

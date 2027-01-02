import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JobVariations, SETTLE_MS, knownDirection } from "./job-variations";
import { JOB_SAVED_EVENT } from "./job-page-fetch";
import { finalCheckReadV1 } from "./final-check-reveal-view";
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
const list=(...variations:unknown[])=>({...workspace([price(1,12500)],id(11)),variations});
const one=(n:number,description:string,revisions:unknown[],current:string|null)=>({...workspace([price(1,12500)],id(11)).variations[0]!,id:id(n),description,currentRevisionId:current,revisions});
/** What the server answers now; every POST is kept, whichever answer is in place. */
const answers=(posts:Record<string,unknown>[],saved:()=>unknown,items:unknown[]=[])=>vi.stubGlobal("fetch",vi.fn().mockImplementation(async(url:string,init?:{method?:string;body?:string})=>{
 if(init?.method==="POST")posts.push(JSON.parse(init.body!));
 return{ok:true,json:async()=>url.endsWith("/final-check")?{state:"completed",items}:saved()};
}));
const refresh=async()=>{window.dispatchEvent(new CustomEvent(JOB_SAVED_EVENT,{detail:{jobId}}));await tick();await tick();return render();};
const approves=(tree:React.ReactNode)=>nodes(tree).filter(n=>n.type==="button"&&n.props.children==="Approve this price").map(n=>n.props.disabled);
it("when a refresh changes what the buttons decide, they wait again and an open rejection closes",async()=>{
 const posts=await open();
 press(render(),"Reject revision");render();await settled();render();
 // The price was changed somewhere else while the question was open.
 answers(posts,()=>workspace([price(1,12500),price(2,15000)],id(12)));
 let tree=await refresh();
 expect(button(tree,"Yes, reject it")).toBeUndefined();
 expect(button(tree,"Approve this price")!.props.disabled).toBe(true);
 await settled();expect(button(render(),"Approve this price")!.props.disabled).toBe(false);
 // The same prices read again leave the buttons alone.
 tree=await refresh();expect(button(tree,"Approve this price")!.props.disabled).toBe(false);
 expect(posts).toEqual([]);
});
it("a refresh that swaps two extras, changes an amount or brings a suggested price makes every Approve wait",async()=>{
 const posts:Record<string,unknown>[]=[],a=one(20,"Shelf",[price(1,12500)],id(11)),b=one(21,"Socket",[{...price(5,9000)}],id(15)),draft=one(22,"Found hatch",[],null);
 answers(posts,()=>list(draft,a,b));render();await tick();await tick();expect(approves(render())).toEqual([false,false]);
 const waits=async()=>{expect(approves(await refresh())).toEqual([true,true]);await settled();expect(approves(render())).toEqual([false,false]);};
 answers(posts,()=>list(draft,b,a));await waits();
 answers(posts,()=>list(draft,b,{...a,revisions:[price(1,99900)]}));await waits();
 // Final Check's answer puts a line above the others without changing any extra.
 vi.spyOn(finalCheckReadV1,"parse").mockReturnValue({state:"completed",items:[{disposition:"confirmed_extra",variationId:id(22),estimatedValuePence:30000}]} as never);
 await waits();vi.restoreAllMocks();expect(posts).toEqual([]);
});
it("two quick saves wait from the second one, and another job starts with no wait",async()=>{
 const posts=await open();
 press(render(),"Change price");type(render(),"New price Fit a rail","150.00");press(render(),"Save new proposed revision");await tick();await tick();render();
 await new Promise(resolve=>setTimeout(resolve,SETTLE_MS/2));
 press(render(),"Change price");type(render(),"New price Fit a rail","160.00");press(render(),"Save new proposed revision");await tick();await tick();render();
 await new Promise(resolve=>setTimeout(resolve,SETTLE_MS/2+100));
 expect(posts).toHaveLength(2);expect(button(render(),"Approve this price")!.props.disabled).toBe(true);
 const next=id(90),other=()=>{hooks.render();const tree=JobVariations({jobId:next,designed:true,legacyPricing:false});hooks.effects();return tree;};
 answers(posts,()=>({...workspace([price(1,12500)],id(11)),jobId:next}));other();await tick();await tick();
 expect(button(other(),"Approve this price")!.props.disabled).toBe(false);
});
it.each([["no price",[],null],["a £0 price",[price(1,0)],id(11)]] as const)("an extra saved with %s asks whether its new price adds or takes off, and never guesses",async(_name,revisions,current)=>{
 const posts:Record<string,unknown>[]=[];answers(posts,()=>list(one(20,"Leave out the shelf",[...revisions],current)));render();await tick();await tick();
 press(render(),"Change price");type(render(),"New price Leave out the shelf","150.00");press(render(),"Save new proposed revision");await settled();
 expect(alerts(render())).toEqual(["Nothing was saved. Choose whether this is extra work or an omission."]);
 expect(focus).toHaveBeenCalledWith(`variation-direction-${id(20)}`);expect(posts).toEqual([]);
 const choice=nodes(render()).find(n=>n.type==="select"&&n.props["aria-label"]==="Extra work or omission Leave out the shelf")!;
 expect(choice.props.value).toBe("");(choice.props.onChange as (e:unknown)=>void)({target:{value:"omission"}});
 press(render(),"Save new proposed revision");await tick();
 expect(posts).toMatchObject([{action:"revise",price:{unitRatePence:15000,direction:"omission"}}]);
});
it("an omission chosen by the builder is still sent after a refresh works out that Final Check found the extra, and a refusal says why",async()=>{
 const posts:Record<string,unknown>[]=[],unpriced=()=>list(one(20,"Leave out the shelf",[],null));
 const found={signalId:id(30),signalRevision:1,description:"shelf",evidence:[],comparisons:{lockedLineIds:[],baselineItemIds:[]},disposition:"confirmed_extra",answer:null,variationId:id(20),estimatedValuePence:9000};
 answers(posts,unpriced);render();await tick();await tick();
 press(render(),"Change price");type(render(),"New price Leave out the shelf","150.00");
 const choice=()=>nodes(render()).find(n=>n.type==="select"&&n.props["aria-label"]==="Extra work or omission Leave out the shelf");
 (choice()!.props.onChange as (e:unknown)=>void)({target:{value:"omission"}});
 answers(posts,unpriced,[found]);await refresh();
 expect(nodes(render()).some(n=>n.type==="p"&&JSON.stringify(n.props.children).includes("Proposed price from the evidence"))).toBe(true);
 expect(choice()!.props.value).toBe("omission");
 vi.stubGlobal("fetch",vi.fn().mockImplementation(async(_url:string,init?:{body?:string})=>{posts.push(JSON.parse(init!.body!));return{ok:false,json:async()=>({code:"CATCH_IS_EXTRA_WORK"})};}));
 press(render(),"Save new proposed revision");await tick();await tick();
 expect(posts).toMatchObject([{action:"revise",price:{unitRatePence:15000,direction:"omission"}}]);
 expect(JSON.stringify(nodes(render()).map(n=>n.props.children))).toContain("it can only be extra work");
 expect(field(render(),"New price Leave out the shelf").props.value).toBe("150.00");
});
it("clearing the choice after Final Check finds the extra asks again, and never saves extra work by itself",async()=>{
 const posts:Record<string,unknown>[]=[],unpriced=()=>list(one(20,"Leave out the shelf",[],null));
 const found={signalId:id(30),signalRevision:1,description:"shelf",evidence:[],comparisons:{lockedLineIds:[],baselineItemIds:[]},disposition:"confirmed_extra",answer:null,variationId:id(20),estimatedValuePence:9000};
 answers(posts,unpriced);render();await tick();await tick();
 press(render(),"Change price");type(render(),"New price Leave out the shelf","150.00");
 const choice=()=>nodes(render()).find(n=>n.type==="select"&&n.props["aria-label"]==="Extra work or omission Leave out the shelf");
 const choose=(value:string)=>(choice()!.props.onChange as (e:unknown)=>void)({target:{value}});
 choose("omission");answers(posts,unpriced,[found]);await refresh();choose("");
 expect(choice()!.props.value).toBe("");
 press(render(),"Save new proposed revision");await settled();
 expect(alerts(render())).toEqual(["Nothing was saved. Choose whether this is extra work or an omission."]);
 expect(posts).toEqual([]);
});
it("a price box left open and unanswered keeps asking when Final Check finds the extra",async()=>{
 const posts:Record<string,unknown>[]=[],unpriced=()=>list(one(20,"Leave out the shelf",[],null));
 answers(posts,unpriced);render();await tick();await tick();
 press(render(),"Change price");type(render(),"New price Leave out the shelf","150.00");
 answers(posts,unpriced,[{signalId:id(30),signalRevision:1,description:"shelf",evidence:[],comparisons:{lockedLineIds:[],baselineItemIds:[]},disposition:"confirmed_extra",answer:null,variationId:id(20),estimatedValuePence:9000}]);await refresh();
 press(render(),"Save new proposed revision");await settled();expect(posts).toEqual([]);
});
it("a priced extra keeps its direction and isn't asked again",()=>{
 expect([knownDirection({signedDeltaPence:-15000},false),knownDirection({signedDeltaPence:15000},false),knownDirection(undefined,true)]).toEqual(["omission","addition","addition"]);
 expect([knownDirection(undefined,false),knownDirection({signedDeltaPence:0},true)]).toEqual([null,null]);
});
it("an omission is never saved without its amount, because a later price would be added instead of taken off",async()=>{
 const posts=await open();
 const change=(type:string,label:string|undefined,value:string)=>{const found=nodes(render()).find(n=>n.type===type&&n.props["aria-label"]===label)!;(found.props.onChange as (e:unknown)=>void)({target:{value}});};
 change("input",undefined,"Leave out the shelf");change("select",undefined,"omission");
 for(const amount of ["","0"]){
  type(render(),"Amount to take off (£)",amount);press(render(),"Add extra");await settled();
  expect(alerts(render())).toEqual(["Nothing was saved. Enter how much this omission takes off, for example 125.00."]);
 }
 expect(posts).toEqual([]);
 type(render(),"Amount to take off (£)","150.00");press(render(),"Add extra");await tick();
 expect(posts).toMatchObject([{action:"propose",price:{unitRatePence:15000,direction:"omission"}}]);
});

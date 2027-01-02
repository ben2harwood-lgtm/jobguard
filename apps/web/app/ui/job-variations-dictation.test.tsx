import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JobVariations } from "./job-variations";
import { JOB_SAVED_EVENT } from "./job-page-fetch";
import { LocalDictation } from "./local-dictation";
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

beforeEach(()=>{vi.stubGlobal("React",React);vi.stubGlobal("window",new EventTarget());});
afterEach(()=>{hooks.reset();vi.unstubAllGlobals();hiddenPanel=false;phoneProp=null;});

// Q144 desktop review (7635799986): consecutive spoken extras, controls during a save, and erasure refresh.
const id=(n:number)=>`19000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const jobId=id(1);
const workspace=(variations:unknown[]=[])=>({version:1,environment:"synthetic_demo",jobId,baselinePence:20000,capPence:0,parentScopeItemId:id(4),approvedAdditionsPence:0,approvedOmissionsPence:0,pendingExtrasPence:0,keepsSaidWords:true,variations});
type Element=React.ReactElement<Record<string,unknown>>;
function nodes(node:React.ReactNode):Element[]{
 if(Array.isArray(node))return node.flatMap(nodes);
 if(!React.isValidElement<Record<string,unknown>>(node))return [];
 return [node,...nodes(node.props.children as React.ReactNode)];
}
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
let hiddenPanel=false;
let phoneProp:unknown=null;
const render=()=>{hooks.render();const tree=JobVariations({jobId,designed:true,legacyPricing:false,hidden:hiddenPanel,phone:phoneProp as never});hooks.effects();return tree;};
const dictation=(tree:React.ReactNode)=>nodes(tree).find(n=>n.type===LocalDictation)!;
const button=(tree:React.ReactNode,label:string)=>nodes(tree).find(n=>n.type==="button"&&n.props.children===label)!;
const fieldset=(tree:React.ReactNode)=>nodes(tree).find(n=>n.type==="fieldset")!;
function setup(){
 const posts:Record<string,unknown>[]=[];
 const fetch=vi.fn().mockImplementation(async(url:string,init?:{method?:string;body?:string})=>{
  if(init?.method==="POST")posts.push(JSON.parse(init.body!));
  return{ok:true,json:async()=>url.endsWith("/final-check")?{state:"completed",items:[]}:workspace()};
 });
 vi.stubGlobal("fetch",fetch);return posts;
}
async function sayAndSave(words:string){
 let tree=render();(dictation(tree).props.onUse as (t:string,r:string)=>void)(words,words);
 tree=render();(button(tree,"Add extra").props.onClick as ()=>void)();await tick();await tick();return render();
}

it("each saved spoken extra gets a fresh dictation, so the next extra carries only its own words",async()=>{
 const posts=setup();render();await tick();render();
 const first=dictation(render()).key;
 let tree=await sayAndSave("Fit a rail");
 const second=dictation(tree).key;
 expect(second).not.toBe(first);
 tree=await sayAndSave("Paint the door");
 expect(dictation(tree).key).not.toBe(second);
 const said=posts.filter(p=>p.action==="propose").map(p=>(p.spoken as {text:string}).text);
 expect(said).toEqual(["Fit a rail","Paint the door"]);
});
it("keeps the same dictation when a save fails, so the builder's words are not lost",async()=>{
 const fetch=vi.fn().mockImplementation(async(url:string,init?:{method?:string})=>init?.method==="POST"?{ok:false,json:async()=>({})}:{ok:true,json:async()=>url.endsWith("/final-check")?{state:"completed",items:[]}:workspace()});
 vi.stubGlobal("fetch",fetch);render();await tick();render();
 const before=dictation(render()).key;
 const tree=await sayAndSave("Fit a rail");
 expect(dictation(tree).key).toBe(before);
});
it("demo 18 Dec: an extra refused after the final account is completed says to use a linked job",async()=>{
 const fetch=vi.fn().mockImplementation(async(url:string,init?:{method?:string})=>init?.method==="POST"?{ok:false,status:422,json:async()=>({code:"POST_LOCK_WORK_REQUIRES_LINKED_JOB"})}:{ok:true,json:async()=>url.endsWith("/final-check")?{state:"completed",items:[]}:workspace()});
 vi.stubGlobal("fetch",fetch);render();await tick();render();
 const text=JSON.stringify(nodes(await sayAndSave("Fit a rail")).map(n=>n.props.children).filter(c=>typeof c==="string"));
 expect(text).toContain("final account is completed, so new extras go on a linked job");
 expect(text).not.toContain("could not be changed");
});
it("the dictation sits outside the fieldset a save disables, and is told not to start or apply while saving",async()=>{
 setup();render();await tick();const tree=render();
 expect(nodes(fieldset(tree)).some(n=>n.type===LocalDictation)).toBe(false);
 expect(dictation(tree).props.applyDisabled).toBe(false);
});
const descriptionInput=(tree:React.ReactNode)=>nodes(tree).find(n=>n.type==="input"&&!n.props["aria-label"])!;
it("round 2 P1: clearing and retyping the description keeps the said words; Don't keep these words drops them",async()=>{
 const posts=setup();render();await tick();let tree=render();
 (dictation(tree).props.onUse as (t:string,r:string)=>void)("We fitted a heated towel rail in the en-suite","We fitted a heated towel rail in the en-suite");
 tree=render();(descriptionInput(tree).props.onChange as (e:unknown)=>void)({target:{value:""}});
 tree=render();(descriptionInput(tree).props.onChange as (e:unknown)=>void)({target:{value:"Towel rail"}});
 tree=render();expect(JSON.stringify(tree)).toContain("We fitted a heated towel rail in the en-suite");
 (button(tree,"Add extra").props.onClick as ()=>void)();await tick();await tick();
 expect(posts.at(-1)).toMatchObject({description:"Towel rail",spoken:{text:"We fitted a heated towel rail in the en-suite"}});
 tree=render();(dictation(tree).props.onUse as (t:string,r:string)=>void)("Paint the door","Paint the door");
 tree=render();(button(tree,"Don't keep these words").props.onClick as ()=>void)();
 tree=render();expect(nodes(tree).some(n=>n.props["data-testid"]==="variation-said-pending")).toBe(false);
 (button(tree,"Add extra").props.onClick as ()=>void)();await tick();await tick();
 expect(posts.at(-1)).not.toHaveProperty("spoken");
});
it("round 2 P2: a refused replacement leaves no earlier words pending",async()=>{
 setup();render();await tick();let tree=render();
 (dictation(tree).props.onUse as (t:string,r:string)=>void)("Fit a rail","Fit a rail");
 tree=render();(dictation(tree).props.onUse as (t:string,r:string)=>void)("   ","   ");
 tree=render();expect(nodes(tree).some(n=>n.props["data-testid"]==="variation-said-pending")).toBe(false);
});
// H1 DK-06 (#1375 desktop Codex 7638419892 P2): a refused replacement also clears the description filled from the earlier
// words, so they can't be saved as an ordinary extra; a description the builder typed or changed stays.
it.each([["empty","   "],["too long","a ".repeat(30_000)]])("DK-06: a refused %s replacement clears the untouched description filled from the earlier words",async(_case,words)=>{
 const posts=setup();render();await tick();let tree=render();
 (dictation(tree).props.onUse as (t:string,r:string)=>void)("Fit a heated towel rail","Fit a heated towel rail");
 tree=render();expect(descriptionInput(tree).props.value).toBe("Fit a heated towel rail");
 (dictation(tree).props.onUse as (t:string,r:string)=>void)(words,words);
 tree=render();expect(descriptionInput(tree).props.value).toBe("");
 expect(button(tree,"Add extra").props.disabled).toBe(true);
 (descriptionInput(tree).props.onChange as (e:unknown)=>void)({target:{value:"Towel rail"}});
 tree=render();(button(tree,"Add extra").props.onClick as ()=>void)();await tick();await tick();
 expect(posts.at(-1)).toMatchObject({description:"Towel rail",captureText:"Towel rail"});
 expect(posts.at(-1)).not.toHaveProperty("spoken");
});
it("DK-06: a refused replacement keeps a description the builder changed after the earlier words",async()=>{
 setup();render();await tick();let tree=render();
 (dictation(tree).props.onUse as (t:string,r:string)=>void)("Fit a heated towel rail","Fit a heated towel rail");
 tree=render();(descriptionInput(tree).props.onChange as (e:unknown)=>void)({target:{value:"Towel rail, en-suite"}});
 tree=render();(dictation(tree).props.onUse as (t:string,r:string)=>void)("   ","   ");
 tree=render();expect(descriptionInput(tree).props.value).toBe("Towel rail, en-suite");
});
it("round 2 P3: the dictation names the real save button, and is told to hold while a save is in flight",async()=>{
 let release!:()=>void;
 const fetch=vi.fn().mockImplementation(async(url:string,init?:{method?:string})=>{
  if(init?.method==="POST")await new Promise<void>(resolve=>{release=resolve;});
  return{ok:true,json:async()=>url.endsWith("/final-check")?{state:"completed",items:[]}:workspace()};
 });
 vi.stubGlobal("fetch",fetch);render();await tick();let tree=render();
 expect(dictation(tree).props.submitLabel).toBe("Add extra");
 (dictation(tree).props.onUse as (t:string,r:string)=>void)("Fit a rail","Fit a rail");
 tree=render();(button(tree,"Add extra").props.onClick as ()=>void)();await tick();
 tree=render();expect(dictation(tree).props.applyDisabled).toBe(true);
 expect(nodes(fieldset(tree)).some(n=>n.type===LocalDictation)).toBe(false);
 release();await tick();await tick();tree=render();expect(dictation(tree).props.applyDisabled).toBe(false);
});
it("round 2 P3: after an erase elsewhere on the page publishes job-saved, the extra's said words are gone",async()=>{
 const said={id:id(7),scopeItemId:id(8),existingScopeItemId:null,lineageParentScopeItemId:id(4),description:"Towel rail",captureText:"Towel rail",saidText:"We fitted a heated towel rail",state:"draft",currentRevisionId:null,revisions:[]};
 let current=workspace([said]);
 vi.stubGlobal("fetch",vi.fn().mockImplementation(async(url:string)=>({ok:true,json:async()=>url.endsWith("/final-check")?{state:"completed",items:[]}:current})));
 render();await tick();let tree=render();
 expect(JSON.stringify(tree)).toContain("We fitted a heated towel rail");
 current=workspace([{...said,saidText:undefined}]);
 window.dispatchEvent(new CustomEvent(JOB_SAVED_EVENT,{detail:{jobId}}));await tick();await tick();tree=render();
 expect(JSON.stringify(tree)).not.toContain("We fitted a heated towel rail");
});
// H1 DK-07 (#1375 desktop Codex 7643302912 P2), replacing round 3 P1's unmount: hiding the panel (switching to Scope) keeps
// the dictation mounted and tells it to stop the microphone, so finished but unused words and their edits are not lost.
it("DK-07: hiding the panel keeps the dictation and its unused words; it is told to stop the microphone",async()=>{
 const posts=setup();render();await tick();let tree=render();
 (dictation(tree).props.onUse as (t:string,r:string)=>void)("Fit a rail","Fit a rail");
 const key=dictation(render()).key;
 (dictation(render()).props.onPending as (p:boolean)=>void)(true);
 hiddenPanel=true;tree=render();
 expect(dictation(tree).props.hidden).toBe(true);
 expect(dictation(tree).key).toBe(key);
 hiddenPanel=false;tree=render();
 expect(dictation(tree).props.hidden).toBe(false);
 expect(dictation(tree).key).toBe(key);
 // Words still waiting in the dictation hold Add until they are used or dropped.
 expect(button(tree,"Add extra").props.disabled).toBe(true);
 (dictation(tree).props.onPending as (p:boolean)=>void)(false);
 tree=render();expect(button(tree,"Add extra").props.disabled).toBe(false);
 (button(tree,"Add extra").props.onClick as ()=>void)();await tick();await tick();
 expect(posts.at(-1)).toMatchObject({spoken:{text:"Fit a rail"}});
});
it("round 3 P2: words being heard or waiting unused hold Add until they are used or dropped",async()=>{
 const posts=setup();render();await tick();let tree=render();
 (descriptionInput(tree).props.onChange as (e:unknown)=>void)({target:{value:"Typed extra"}});
 tree=render();(dictation(tree).props.onPending as (p:boolean)=>void)(true);
 tree=render();expect(button(tree,"Add extra").props.disabled).toBe(true);
 expect(JSON.stringify(tree)).toContain("Press Use these words, or Don't keep these words, before adding this extra.");
 (button(tree,"Add extra").props.onClick as ()=>void)();await tick();
 expect(posts).toHaveLength(0);
 (button(render(),"Don't keep these words").props.onClick as ()=>void)();
 tree=render();expect(button(tree,"Add extra").props.disabled).toBe(false);
 expect(descriptionInput(tree).props.value).toBe("Typed extra"); // a typed description is the builder's own
});
it("round 3 P2: dropping the words clears an untouched description filled from them, and saves neither",async()=>{
 const posts=setup();render();await tick();let tree=render();
 (dictation(tree).props.onUse as (t:string,r:string)=>void)("Fit a heated towel rail","Fit a heated towel rail");
 tree=render();expect(descriptionInput(tree).props.value).toBe("Fit a heated towel rail");
 (button(tree,"Don't keep these words").props.onClick as ()=>void)();
 tree=render();expect(descriptionInput(tree).props.value).toBe("");
 (descriptionInput(tree).props.onChange as (e:unknown)=>void)({target:{value:"Towel rail"}});
 tree=render();(button(tree,"Add extra").props.onClick as ()=>void)();await tick();await tick();
 expect(posts.at(-1)).toMatchObject({description:"Towel rail",captureText:"Towel rail"});
 expect(posts.at(-1)).not.toHaveProperty("spoken");
});
it("tells the builder the said words are kept only when the extra is added",async()=>{
 setup();render();await tick();let tree=render();
 (dictation(tree).props.onUse as (t:string,r:string)=>void)("Fit a rail","Fit a rail");tree=render();
 expect(JSON.stringify(tree)).toContain("kept with this extra when you press Add extra");
});

// H1 VR-02 (#1375 desktop Codex P2 7637775191): a lost answer after a committed propose must not let a resubmit add a
// second extra. The same extra keeps its proposal and scope ids until its outcome is known, so the server replays it.
function respond(outcomes:("lost"|"ok"|"refused"|"server"|"readFailed")[]){
 const posts:Record<string,unknown>[]=[];
 vi.stubGlobal("fetch",vi.fn().mockImplementation(async(url:string,init?:{method?:string;body?:string})=>{
  if(init?.method==="POST"){posts.push(JSON.parse(init.body!));const outcome=outcomes.shift()??"ok";
   if(outcome==="lost")throw new TypeError("network");
   if(outcome==="refused")return{ok:false,status:409,json:async()=>({code:"VARIATION_COMMAND_CONFLICT"})};
   if(outcome==="server")return{ok:false,status:503,json:async()=>({})};
   // #1454 Codex P1: the extra was saved, then the route's read of the workspace failed and it answered 400.
   if(outcome==="readFailed")return{ok:false,status:400,json:async()=>({code:"DATABASE_UNAVAILABLE"})};}
  return{ok:true,json:async()=>url.endsWith("/final-check")?{state:"completed",items:[]}:workspace()};
 }));
 return posts;
}
async function typeAndAdd(text:string){
 let tree=render();(descriptionInput(tree).props.onChange as (e:unknown)=>void)({target:{value:text}});
 tree=render();(button(tree,"Add extra").props.onClick as ()=>void)();await tick();await tick();return render();
}
const ids=(post:Record<string,unknown>|undefined)=>[post?.proposalId,post?.scopeItemId];
it("VR-02: after a lost answer, pressing Add again for the same extra sends the same ids, so it is never added twice",async()=>{
 const posts=respond(["lost","ok"]);render();await tick();render();
 await typeAndAdd("Fit a rail");
 await typeAndAdd("Fit a rail");
 expect(posts.filter(p=>p.action==="propose")).toHaveLength(2);
 expect(ids(posts[1])).toEqual(ids(posts[0]));
});
it("VR-02: a server error or a refusal keeps the ids too; only a saved extra lets the next one start fresh",async()=>{
 const posts=respond(["server","ok","ok","refused","ok"]);render();await tick();render();
 await typeAndAdd("Fit a rail");await typeAndAdd("Fit a rail");
 expect(ids(posts[1])).toEqual(ids(posts[0]));
 await typeAndAdd("Fit a rail");
 expect(posts[2]!.proposalId).not.toBe(posts[1]!.proposalId);
 await typeAndAdd("Paint the door");await typeAndAdd("Paint the door");
 expect(ids(posts[4])).toEqual(ids(posts[3]));
});
it("VR-02 (#1454 Codex P1): a 400 after a committed save keeps the ids, so pressing Add again replays the same extra",async()=>{
 const posts=respond(["readFailed","ok"]);render();await tick();render();
 await typeAndAdd("Fit a rail");
 await typeAndAdd("Fit a rail");
 expect(posts.filter(p=>p.action==="propose")).toHaveLength(2);
 expect(ids(posts[1])).toEqual(ids(posts[0]));
});
it("VR-02: changing the extra after a lost answer makes it a different extra with new ids",async()=>{
 const posts=respond(["lost","ok"]);render();await tick();render();
 await typeAndAdd("Fit a rail");
 await typeAndAdd("Fit two rails");
 expect(posts[1]!.proposalId).not.toBe(posts[0]!.proposalId);
});
it("CW-06: says an extra has no price only while one is being written without a price",async()=>{
 setup();render();await tick();
 const noPrice=(tree:React.ReactNode)=>nodes(tree).some(n=>n.props["data-testid"]==="variation-no-price");
 const input=(tree:React.ReactNode,label:string)=>nodes(tree).find(n=>n.type==="label"&&(n.props.children as React.ReactNode[])[0]===label)!;
 const type=(tree:React.ReactNode,label:string,value:string)=>{
  const field=nodes(input(tree,label).props.children as React.ReactNode).find(n=>n.type==="input")!;
  (field.props.onChange as (e:{target:{value:string}})=>void)({target:{value}});
 };
 let tree=render();
 expect(noPrice(tree)).toBe(false);
 type(tree,"Description","Fit a rail");tree=render();
 expect(noPrice(tree)).toBe(true);
 type(tree,"Price (£, optional)","40.00");tree=render();
 expect(noPrice(tree)).toBe(false);
});

// Outside review (Neon, 03249d2f): a price typed before signal drops must not lock the form. It stays editable, so the
// builder can clear it and save a draft, and Add extra stays pressable.
it("keeps the price box and Add extra usable when signal drops with a price typed",async()=>{
 setup();vi.stubGlobal("navigator",{onLine:true});
 const queue=vi.fn(async()=>undefined);phoneProp={read:async()=>null,edit:async()=>undefined,queue};
 render();await tick();render();await tick();
 let tree=render();
 const price=()=>nodes(render()).find(n=>n.type==="input"&&n.props["aria-label"]==="Variation price (£, optional)")!;
 (nodes(tree).find(n=>n.type==="input"&&!n.props["aria-label"])!.props.onChange as (e:unknown)=>void)({target:{value:"Fit a rail"}});
 (price().props.onChange as (e:unknown)=>void)({target:{value:"125.00"}});
 vi.stubGlobal("navigator",{onLine:false});window.dispatchEvent(new Event("offline"));
 tree=render();
 expect(price().props.disabled).toBeFalsy();
 expect(button(tree,"Add extra").props.disabled).toBe(false);
 (price().props.onChange as (e:unknown)=>void)({target:{value:""}});
 expect(price().props.value).toBe("");
 tree=render();expect(button(tree,"Add extra").props.disabled).toBe(false);
 (button(tree,"Add extra").props.onClick as ()=>void)();await tick();await tick();
 expect(queue).toHaveBeenCalledTimes(1); // saved as a draft on the phone
});

it("CW-19: extras use the common capture control and focus their existing description field", async()=>{
 setup();render();await tick();const tree=render(),voice=dictation(tree);
 expect(voice.props.startLabel).toBe("Say the extra");
 expect(voice.props.hostedSpeech).toBeUndefined();
 expect(voice.props.typedInputId).toBe("variation-description");
 expect(nodes(tree).find(n=>n.type==="input"&&n.props.id===voice.props.typedInputId)).toBeDefined();
});

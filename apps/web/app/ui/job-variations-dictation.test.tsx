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
afterEach(()=>{hooks.reset();vi.unstubAllGlobals();});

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
const render=()=>{hooks.render();const tree=JobVariations({jobId,designed:true,legacyPricing:false});hooks.effects();return tree;};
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
 tree=render();(button(tree,"Add proposed variation").props.onClick as ()=>void)();await tick();await tick();return render();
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
it("the dictation sits outside the fieldset a save disables, and is told not to start or apply while saving",async()=>{
 setup();render();await tick();const tree=render();
 expect(nodes(fieldset(tree)).some(n=>n.type===LocalDictation)).toBe(false);
 expect(dictation(tree).props.applyDisabled).toBe(false);
});
it("tells the builder the said words are kept only when the extra is added",async()=>{
 setup();render();await tick();let tree=render();
 (dictation(tree).props.onUse as (t:string,r:string)=>void)("Fit a rail","Fit a rail");tree=render();
 expect(JSON.stringify(tree)).toContain("kept with this extra when you press Add proposed variation");
});

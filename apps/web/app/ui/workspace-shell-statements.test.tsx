import * as React from "react";
import { afterEach,expect,it,vi } from "vitest";
import { WorkspaceShell } from "./workspace-shell";
import { SimulationFeeStatements } from "./simulation-fee-statements";
import { PaymentFeeStatements } from "./payment-fee-statements";
import { PracticeFacts } from "./practice-facts";
import { PracticeReceipts } from "./practice-receipts";
import { RecoveryAllocations } from "./recovery-allocations";
import { RecoveryCases } from "./recovery-cases";
const state=vi.hoisted(()=>({values:[] as unknown[]}));
vi.mock("react",async original=>({...await original<typeof import("react")>(),useState:()=>[state.values.shift(),vi.fn()],useRef:(current:unknown)=>({current}),useCallback:(fn:unknown)=>fn,useEffect:()=>undefined}));
afterEach(()=>vi.unstubAllGlobals());
const jobId="11111111-1111-4111-8111-111111111112";
const refusedInPilot:unknown[]=[PracticeReceipts,PracticeFacts,RecoveryAllocations,RecoveryCases,PaymentFeeStatements,SimulationFeeStatements];
function panels(node:React.ReactNode,wanted:unknown[]=[SimulationFeeStatements]):React.ReactElement[]{
 if(Array.isArray(node))return node.flatMap(child=>panels(child,wanted));
 if(!React.isValidElement<{children?:React.ReactNode}>(node))return [];
 return wanted.includes(node.type)?[node]:panels(node.props.children,wanted);
}
for(const capture of [false,true])it.each(["draft","quoting","accepted","live","invoiced","paid","lost"])(`capture=${capture}: mounts statement reads only for started work (%s)`,status=>{
 vi.stubGlobal("React",React);
 const job={id:jobId,status,title:"Fictional job",revision:1};
 state.values=capture?[null,{jobId,status,proposal:{lines:[]}},null,false,""]:[job,null,null,false,""];
 expect(panels(WorkspaceShell({jobId}))).toHaveLength(["live","invoiced","paid"].includes(status)?1:0);
});
// From the money builder's pilot-calls check (23 Dec): with practiceTools off, neither view mounts a practice money panel,
// including the older view shown when a job has no saved recording.
it.each([false,true])("with practice tools off, no practice money panel is mounted (capture=%s)",capture=>{
 vi.stubGlobal("React",React);
 const open=(practiceTools:boolean)=>{
  state.values=capture?[null,{jobId,status:"live",proposal:{lines:[]}},null,false,""]:[{id:jobId,status:"live",title:"Fictional job",revision:1},null,null,false,""];
  return panels(WorkspaceShell({jobId,practiceTools}),refusedInPilot);
 };
 expect(open(true).length).toBeGreaterThanOrEqual(capture?5:3);
 expect(open(false)).toHaveLength(0);
});

import { RamsLink } from "../rams/rams-link";
import { DesignedJob } from "../../../jobs-screens";
import { WorkspaceShell } from "../../../../ui/workspace-shell";
import { WorkPlan } from "./work-plan";
import { MerchantOrder } from "../../../../ui/merchant-order";
import { currentCrewSessionScope } from "../../../../lib/crew-session-scope";
import { CrewWorkspace } from "../../../crew/crew-contacts";

export const metadata = { title: "JobGuard · Job work" };
// The existing job workspace (quote, proof, extras, materials, final bill), hosted in the design.
export default async function JobWorkPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const v2 = process.env.JOBGUARD_LOCAL_V2 === "1";
  const scope = v2 ? await currentCrewSessionScope() : "";
  const plan = v2 ? <CrewWorkspace key={scope} scope={scope}><WorkPlan key={id} jobId={id}/></CrewWorkspace> : undefined;
  return <DesignedJob jobId={id} tab="work" plan={plan}>
    <WorkspaceShell jobId={id}/>
    {v2 && <RamsLink jobId={id}/>}
    {process.env.JOBGUARD_ENV === "synthetic_demo" && <MerchantOrder key={id} jobId={id}/>}
  </DesignedJob>;
}

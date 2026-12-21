import { cookies } from "next/headers";
import { V2CalendarFeed } from "../../../../ui/v2-calendar-feed";
import { RamsLink } from "../rams/rams-link";
import { V2HireItems } from "../../../../ui/v2-hire-items";
import { DesignedJob } from "../../../jobs-screens";
import { WorkspaceShell } from "../../../../ui/workspace-shell";
import { WorkPlan } from "./work-plan";
import { AfternoonCheck } from "./afternoon-check";
import { TaskProgress } from "./task-progress";
import { CrewLists } from "./crew-lists";
import { Measurements } from "./measurements";
import { Materials } from "./materials";
import { MerchantOrder } from "../../../../ui/merchant-order";
import { Legacy } from "../../../designed-ui";
import { Briefs } from "./briefs";
import { V2FactReplies } from "../../../../ui/v2-fact-replies";
import { V2SpokenQuestions } from "../../../../ui/v2-spoken-questions";
import { V2DataKeeping } from "../../../../ui/v2-data-keeping";

export const metadata = { title: "Job work" };
// The existing job workspace (quote, proof, extras, materials, final bill), hosted in the design.
export default async function JobWorkPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const jar = await cookies();
  const companyOnly = Boolean(jar.get("jobguard_session") && !jar.get("jg_session"));
  return <DesignedJob jobId={id} tab="work" planned={process.env.JOBGUARD_LOCAL_V2 === "1"} plan={process.env.JOBGUARD_LOCAL_V2 === "1" ? <><WorkPlan key={id} jobId={id}/><AfternoonCheck key={`tomorrow:${id}`} jobId={id}/><TaskProgress key={`progress:${id}`} jobId={id}/><CrewLists key={`crew-lists:${id}`} jobId={id}/><Measurements key={`measurements:${id}`} jobId={id}/><Materials key={`materials:${id}`} jobId={id}/></> : undefined}>{process.env.JOBGUARD_LOCAL_V2 === "1" && process.env.JOBGUARD_ENV === "synthetic_demo" && <a className="btn primary" href={`/jobs/${id}/walk`}>Walk the job</a>}<WorkspaceShell designed jobId={id} companyOnly={companyOnly}/>{process.env.JOBGUARD_LOCAL_V2 === "1" && <Legacy label="Risk assessment" cards><RamsLink jobId={id}/></Legacy>}{process.env.JOBGUARD_ENV === "synthetic_demo" && <Legacy label="Merchant order" cards><MerchantOrder key={id} jobId={id}/></Legacy>}{process.env.JOBGUARD_LOCAL_V2 === "1" && <Legacy label="Calendar feed" cards><V2CalendarFeed key={`calendar-${id}`} jobId={id}/></Legacy>}{process.env.JOBGUARD_LOCAL_V2 === "1" && <Briefs key={id} jobId={id}/>}{process.env.JOBGUARD_LOCAL_V2 === "1" && <V2SpokenQuestions key={`spoken-${id}`} jobId={id}/>}{process.env.JOBGUARD_LOCAL_V2 === "1" && <V2FactReplies jobId={id}/>}{process.env.JOBGUARD_LOCAL_V2 === "1" && <Legacy label="Hire" cards><V2HireItems key={`hire-${id}`} jobId={id}/></Legacy>}{process.env.JOBGUARD_LOCAL_V2 === "1" && <V2DataKeeping key={`keeping-${id}`} jobId={id}/>}</DesignedJob>;
}

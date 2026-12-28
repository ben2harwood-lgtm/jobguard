import { v2FeatureMode } from "@jobguard/core";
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
import { v2FeatureMode } from "@jobguard/core";

export const metadata = { title: "Job work" };
// The existing job workspace (quote, proof, extras, materials, final bill), hosted in the design.
export default async function JobWorkPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const v2 = process.env.JOBGUARD_LOCAL_V2 === "1", demo = process.env.JOBGUARD_ENV === "synthetic_demo";
  const pilot = v2FeatureMode(process.env) === "pilot";
  // CW-09: the sections, grouped by the stage of the job they belong to. Only the job's current stage opens.
  return <DesignedJob jobId={id} tab="work" planned={v2} stages={{
    job: <>
      {v2 && demo && <a className="btn primary" id="walk-the-job" href={`/jobs/${id}/walk`}>Walk the job</a>}
      {/* CW-46 quote area: pilot builders see their own real job, without the practice examples; the demo-only practice tools are not mounted. */}
      {pilot ? <WorkspaceShell designed pilot jobId={id} practiceTools={false}/> : <WorkspaceShell designed jobId={id}/>}
      {v2 && <V2SpokenQuestions key={`spoken-${id}`} jobId={id}/>}
      {/* CW-46: replies stay refused on the server in the pilot; say so plainly instead of showing a load error. */}
      {v2 && (pilot ? <section aria-labelledby="fact-replies-heading" className="card" data-testid="v2-fact-replies-pilot">
        <h2 id="fact-replies-heading">Replies</h2><p>Replies from customers, suppliers and crew aren’t switched on in the pilot yet, so nothing is collected here.</p>
      </section> : <V2FactReplies jobId={id}/>)}
    </>,
    plan: v2 ? <><WorkPlan key={id} jobId={id}/><AfternoonCheck key={`tomorrow:${id}`} jobId={id}/><CrewLists key={`crew-lists:${id}`} jobId={id}/><Briefs key={id} jobId={id}/></> : null,
    site: v2 ? <><TaskProgress key={`progress:${id}`} jobId={id}/><Measurements key={`measurements:${id}`} jobId={id}/><Materials key={`materials:${id}`} jobId={id}/></> : null,
    more: v2 || demo ? <>
      {v2 && <Legacy label="Risk assessment" cards><RamsLink jobId={id}/></Legacy>}
      {demo && <Legacy label="Merchant order" cards><MerchantOrder key={id} jobId={id}/></Legacy>}
      {v2 && <div id="calendar-link"><Legacy label="Calendar feed" cards><V2CalendarFeed key={`calendar-${id}`} jobId={id}/></Legacy></div>}
      {v2 && <div id="hire-items"><Legacy label="Hire" cards><V2HireItems key={`hire-${id}`} jobId={id}/></Legacy></div>}
      {v2 && <V2DataKeeping key={`keeping-${id}`} jobId={id}/>}
    </> : null,
  }}/>;
}

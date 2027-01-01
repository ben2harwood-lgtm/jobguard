import { v2FeatureMode } from "@jobguard/core";
import { FirstJobTrial } from "../../../ui/first-job-trial";
export const dynamic = "force-dynamic";
export default async function TrialPage({params}:{params:Promise<{id:string}>}){
  const {id}=await params;
  // The pilot charges nothing and has no trial, so it never shows the practice card screen.
  if(v2FeatureMode(process.env)==="pilot")return <main className="workspace-page"><h1>Your pilot job</h1><p>The pilot is free. Nothing is charged.</p><p><a className="workspace-back" href={`/jobs/${id}`}>Back to job</a></p></main>;
  return <FirstJobTrial jobId={id}/>;
}

import { v2FeatureMode } from "@jobguard/core";
import { DesignedToday } from "../home-screens";

export const metadata = { title: "Today" };
// CW-22: only V2 marks a practice job, so only V2 offers one. Not in the pilot yet: there the job screens still show
// the send buttons on a practice job (the database refuses them), so the practice job is not plainly kept apart.
export const dynamic = "force-dynamic";
export default function TodayPage() { return <DesignedToday practice={process.env.JOBGUARD_LOCAL_V2 === "1" && v2FeatureMode(process.env) !== "pilot"}/>; }

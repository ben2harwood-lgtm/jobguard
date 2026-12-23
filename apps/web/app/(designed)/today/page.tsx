import { DesignedToday } from "../home-screens";

export const metadata = { title: "Today" };
// CW-22: only V2 marks a practice job, so only V2 offers one.
export default function TodayPage() { return <DesignedToday practice={process.env.JOBGUARD_LOCAL_V2 === "1"}/>; }

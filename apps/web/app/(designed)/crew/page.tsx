import { notFound } from "next/navigation";
import { currentCrewSessionScope } from "../../lib/crew-session-scope";
import { CrewScreen } from "./crew-screen";

export const metadata = { title: "JobGuard · Your crew" };
// V2-C3C-UI, V2 only.
export default async function CrewPage() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") notFound();
  return <CrewScreen scope={await currentCrewSessionScope()}/>;
}

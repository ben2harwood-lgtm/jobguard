import { notFound } from "next/navigation";
import { NeedHelpScreen } from "./need-help-screen";

export const metadata = { title: "I need help" };
export const dynamic = "force-dynamic";
// FM-M1b: the builder's "I need help" screen, on Complete Works only (rehearsal and the pilot).
export default function NeedHelpPage() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || !["synthetic_demo", "pilot_no_charge"].includes(process.env.JOBGUARD_ENV ?? "")) notFound();
  return <NeedHelpScreen/>;
}

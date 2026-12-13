import { notFound } from "next/navigation";
import { GettingStartedScreen } from "./start-screen";

export const metadata = { title: "JobGuard · Getting started" };
// V2-DF-17, V2 only: the prices and crew it reads exist only there.
export default function GettingStartedPage() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") notFound();
  return <GettingStartedScreen/>;
}

import { notFound } from "next/navigation";
import { v2FeatureMode } from "@jobguard/core";
import { GettingStartedScreen } from "./start-screen";

export const metadata = { title: "Getting started" };
// V2-DF-17, V2 only: the prices and crew it reads exist only there. CW-46: rehearsal and the pilot.
export default function GettingStartedPage() {
  const mode = v2FeatureMode(process.env);
  if (mode === null) notFound();
  // CW-46 plan area: /crew stays shut in the pilot until CREW-PS (#1668), so the crew step links nowhere there.
  return <GettingStartedScreen crewOpen={mode !== "pilot"}/>;
}

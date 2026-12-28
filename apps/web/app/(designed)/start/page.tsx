import { notFound } from "next/navigation";
import { v2FeatureMode } from "@jobguard/core";
import { GettingStartedScreen } from "./start-screen";

export const metadata = { title: "Getting started" };
// V2-DF-17, V2 only: the prices and crew it reads exist only there. CW-46: rehearsal and the pilot.
export default function GettingStartedPage() {
  if (v2FeatureMode(process.env) === null) notFound();
  return <GettingStartedScreen/>;
}

import { notFound } from "next/navigation";
import { v2FeatureMode } from "@jobguard/core";
import { WorkMock } from "./work-mock";

export const dynamic = "force-dynamic";

export default function V2MockPage() {
  // Design mocks: local V2 only, never on the public pilot (PH-1).
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || v2FeatureMode(process.env) === "pilot") notFound();
  return <WorkMock/>;
}

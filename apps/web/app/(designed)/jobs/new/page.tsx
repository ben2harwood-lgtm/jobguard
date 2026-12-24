import { v2FeatureMode } from "@jobguard/core";
import { DesignedNewJob } from "../../jobs-screens";
import { hostedSpeechEnabled } from "../../../lib/hosted-speech-server";

export const metadata = { title: "New job" };
// Read the deployment's hosted-speech setting per request, so a local-only deployment never offers or probes it.
export const dynamic = "force-dynamic";
// The guided practice job (?practice=1) is off in the V2 pilot for now (see today/page.tsx).
export default function NewJobPage() {
  if (v2FeatureMode(process.env) === "pilot") return <DesignedNewJob hostedSpeech={hostedSpeechEnabled(process.env)} practice={false}/>;
  return <DesignedNewJob hostedSpeech={hostedSpeechEnabled(process.env)}/>;
}

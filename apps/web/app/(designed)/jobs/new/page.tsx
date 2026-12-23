import { DesignedNewJob } from "../../jobs-screens";
import { v2FeatureMode } from "@jobguard/core";
import { hostedSpeechEnabled } from "../../../lib/hosted-speech-server";

export const metadata = { title: "New job" };
// Read the deployment's hosted-speech setting per request, so a local-only deployment never offers or probes it.
export const dynamic = "force-dynamic";
// CW-46: in the V2 pilot the job is the builder's own, so the screen doesn't call it a demo.
export default function NewJobPage() { return <DesignedNewJob hostedSpeech={hostedSpeechEnabled(process.env)} pilot={v2FeatureMode(process.env) === "pilot"}/>; }

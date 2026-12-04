import { DesignedNewJob } from "../../jobs-screens";
import { hostedSpeechEnabled } from "../../../lib/hosted-speech-server";

export const metadata = { title: "JobGuard · New job" };
// Read the deployment's hosted-speech setting per request, so a local-only deployment never offers or probes it.
export const dynamic = "force-dynamic";
export default function NewJobPage() { return <DesignedNewJob hostedSpeech={hostedSpeechEnabled(process.env)}/>; }

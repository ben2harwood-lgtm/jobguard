import { v2FeatureMode } from "@jobguard/core";
import { BusinessValueV3 } from "../ui/business-value-v3";
export const dynamic = "force-dynamic";
// The pilot charges nothing, so its page leaves out the illustrated fees and subscription.
export default function Page() { return <BusinessValueV3 showFees={v2FeatureMode(process.env) !== "pilot"}/>; }

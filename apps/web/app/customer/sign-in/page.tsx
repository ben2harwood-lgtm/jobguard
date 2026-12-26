export const dynamic = "force-dynamic";
export const metadata = { referrer: "no-referrer", robots: { index: false, follow: false } } as const;
import { v2FeatureMode } from "@jobguard/core";
import CustomerSignin from "./signin";
import PilotOpenQuote from "./pilot-open";
// CW-47: in the V2 pilot a real customer arrives from their builder's email, for the quote only.
export default function Page() { return v2FeatureMode(process.env) === "pilot" ? <PilotOpenQuote /> : <CustomerSignin />; }

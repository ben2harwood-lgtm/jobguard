export const dynamic = "force-dynamic";
export const metadata = { referrer: "no-referrer", robots: { index: false, follow: false } } as const;
import { v2FeatureMode } from "@jobguard/core";
import CustomerExtras from "./extras";
import PilotCustomerExtra from "./pilot-extra";
// CW-47 extras send: in the pilot the customer arrives from an extra link and sees that one extra.
export default function Page() { return v2FeatureMode(process.env) === "pilot" ? <PilotCustomerExtra/> : <CustomerExtras/>; }

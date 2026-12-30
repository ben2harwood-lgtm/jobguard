export const dynamic = "force-dynamic";
export const metadata = { referrer: "no-referrer", robots: { index: false, follow: false } } as const;
import { v2FeatureMode } from "@jobguard/core";
import CustomerQuote from "./quote";
import PilotCustomerQuote from "./pilot-quote";
export default function Page() { return v2FeatureMode(process.env) === "pilot" ? <PilotCustomerQuote /> : <CustomerQuote />; }

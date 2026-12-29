import type { Metadata } from "next";
import "./styles.css";
import { v2FeatureMode } from "@jobguard/core";
import { BRAND_NAME, PRODUCT_NAME } from "./brand";
import { PilotModeProvider, PilotNotice } from "./ui/pilot-mode";

// CW-46: the notice depends on JOBGUARD_ENV, which the pilot image only gets when its containers run, so every page
// is rendered when served; a page prerendered at build time would show the practice notice in the pilot.
export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: { default: PRODUCT_NAME, template: `%s · ${BRAND_NAME}` }, description: "Know where every job stands" };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // CW-46: pilot builders work on their own real jobs, so the practice notice would be untrue there. Sends happen
  // only on the builder's own tap; nothing is charged.
  const pilot = v2FeatureMode(process.env) === "pilot";
  const notice = pilot
    ? <PilotNotice />
    : <section aria-label="Practice sandbox"><div className="sandbox-banner" role="note" aria-label="Practice sandbox notice">Practice sandbox — synthetic data; nothing is sent or charged</div></section>;
  return <html lang="en-GB"><body>{notice}<PilotModeProvider pilot={pilot}>{children}</PilotModeProvider></body></html>;
}

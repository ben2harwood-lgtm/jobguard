import "./design.css";
import "./design-fit.css";
import "./design-tools.css";
import { V2CloseOutRoute } from "../ui/close-out-route";

import { PhoneInstall } from "../ui/phone-install";
import { PhoneCaptureRoute } from "../ui/phone-capture";
import { phoneCaptureOpen } from "../lib/phone-capture-open";

export function generateMetadata() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return {};
  return {
    manifest: "/complete-works.webmanifest", icons: { apple: "/cw-192.png" },
    appleWebApp: { capable: true, title: "Complete Works" },
  };
}

// Screens rebuilt from the approved clickable design. The stylesheet is scoped under
// .jgd, so it only styles pages in this route group.
// On JobGuard Ultimate every designed page reads and writes close-out through V2's own route (Work, Money and the
// shared job checks alike), so the route choice is made once here.
// CW-40c: it is made per request. A static page (Today, To check) would otherwise bake in the build's environment,
// where JOBGUARD_LOCAL_V2 is not set, and the layout it renders stays for every page opened from it. The job checks
// then asked main's lock read, which refuses a V2 job with a final account, and "Some job checks could not be
// loaded" showed on healthy jobs.
export const dynamic = "force-dynamic";
export default function DesignedLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const capture = phoneCaptureOpen(process.env);
  return <div className="jgd">{process.env.JOBGUARD_LOCAL_V2 === "1" ? (
    <V2CloseOutRoute>
      <PhoneInstall capture={capture}>
        {capture ? <PhoneCaptureRoute>{children}</PhoneCaptureRoute> : children}
      </PhoneInstall>
    </V2CloseOutRoute>
  ) : children}</div>;
}

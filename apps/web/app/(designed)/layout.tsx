import "./design.css";
import "./design-fit.css";
import "./design-tools.css";
import "./design-floor.css";
import { V2CloseOutRoute } from "../ui/close-out-route";

// Screens rebuilt from the approved clickable design. The stylesheet is scoped under
// .jgd, so it only styles pages in this route group.
// On JobGuard Ultimate every designed page reads and writes close-out through V2's own route (Work, Money and the
// shared job checks alike), so the route choice is made once here.
export default function DesignedLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <div className="jgd">{process.env.JOBGUARD_LOCAL_V2 === "1" ? <V2CloseOutRoute>{children}</V2CloseOutRoute> : children}</div>;
}

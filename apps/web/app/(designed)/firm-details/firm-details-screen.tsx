"use client";
import { FirmDetailsScreen } from "../../firm-details/firm-details";
import { Shell, StateScreen, useWorkspace } from "../designed-ui";

/**
 * CW-40e: firm details in the designed shell for a practice session. The shell needs /api/session, which only a home
 * practice session has, so a contractor session or an identity session with no linked practice session still gets
 * the plain form: it reads /api/firm-profile, whose own sign-in accepts those sessions (Codex P2 on #1595).
 */
export function DesignedFirmDetails() {
  const [load, retry] = useWorkspace();
  if (load.state === "ready") return <Shell workspace={load.workspace} title="Your firm details." subtitle="Your trading name, address and contact details, as your customers see them." active="more">
    <FirmDetailsScreen designed/>
  </Shell>;
  if (load.state === "loading" || load.state === "changed") return <StateScreen load={load} retry={retry} title="Your firm details." active="more"/>;
  return <main><FirmDetailsScreen/></main>;
}

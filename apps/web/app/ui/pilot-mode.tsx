"use client";
import { createContext, useContext, type ReactNode } from "react";
import { usePathname } from "next/navigation";

// CW-46/47: the root layout says once whether this is the V2 pilot, so a screen can swap its practice-only controls
// for the pilot's real ones without each page threading a prop. Everywhere outside the pilot it is false.
const PilotMode = createContext(false);
// The same fact for render code that can't call a hook (screens whose tests drive their hooks by call order). It is one
// value for the whole process (the deployment's mode), set by the provider before any screen below it renders.
let pilotModeValue = false;
export function PilotModeProvider({ pilot, children }: { pilot: boolean; children: ReactNode }) {
  pilotModeValue = pilot;
  return <PilotMode.Provider value={pilot}>{children}</PilotMode.Provider>;
}
export function usePilotMode(): boolean { return useContext(PilotMode); }
export function pilotModeNow(): boolean { return pilotModeValue; }
/** Shows its children everywhere but the pilot, where it shows `pilot` instead (practice-only controls and wording). */
export function PracticeOnly({ children, pilot = null }: { children: ReactNode; pilot?: ReactNode }) {
  return <>{usePilotMode() ? pilot : children}</>;
}
/** CW-31: the builder's pilot notice. A customer opening their quote never sees it: it is the builder's note, not theirs. */
export function PilotNotice() {
  if (usePathname()?.startsWith("/customer")) return null;
  return <section aria-label="Pilot"><div className="sandbox-banner" role="note" aria-label="Pilot notice">Pilot — nothing is charged</div></section>;
}

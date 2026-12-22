import "server-only";
import { cache } from "react";
import { demoActor } from "../lib/northside-server";
import { homeForRole, type OfficeHome } from "./role-home";

/** The role of the signed-in member, through the check the approvals screen already uses. Null when it can't be read. */
export const currentHome = cache(async (): Promise<{ home: OfficeHome | null } | null> => {
  try { return { home: homeForRole((await demoActor()).role) }; } catch { return null; }
});

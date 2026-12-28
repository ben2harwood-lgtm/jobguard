import { cookies } from "next/headers";
import { authenticatePracticeSession } from "@jobguard/db";
import { JobGuardApp } from "../ui/jobguard-app";
import { IdentitySignIn } from "../sign-in/sign-in";
import { practiceFirmName } from "../lib/contracts";
import { syntheticPool } from "../lib/synthetic-server";
import { authenticateLinkedPractice, enforcePracticePair, pairingCookie } from "../lib/linked-practice-entry";
export const dynamic = "force-dynamic";
export default async function PracticeCompanyPage({ searchParams }: { searchParams: Promise<{ name?: string | string[] }> }) {
  const jar = await cookies(), token = jar.get("jg_session")?.value;
  // V2 has no anonymous practice firm (its database refuses a blank-firm start), so a browser with no sign-in and no
  // practice cookie, for example straight after Sign out, is signed out: say so and offer sign-in, not a failed start.
  if (process.env.JOBGUARD_LOCAL_V2 === "1" && !token && !jar.get("jobguard_session") && !jar.get(pairingCookie)) {
    return <><p role="status">You&apos;re signed out. Sign in to open your jobs.</p><IdentitySignIn embedded/></>;
  }
  try {
    if (jar.get("jobguard_session") || jar.get(pairingCookie)) {
      const { session } = await authenticateLinkedPractice(syntheticPool(), token);
      return <><IdentitySignIn embedded/><JobGuardApp blankPractice linkedPractice practiceFirmLabel={session.memberships[0]!.name}/></>;
    }
    if (token) {
      await authenticatePracticeSession(syntheticPool(), token);
      await enforcePracticePair(syntheticPool(), token);
    }
  } catch {
    return <><p role="alert">Your practice access could not be confirmed. Your previous jobs have not been deleted. Use Open my jobs after signing in to re-enter your current practice firm.</p><IdentitySignIn embedded/></>;
  }
  const { name } = await searchParams;
  return <JobGuardApp blankPractice practiceFirmLabel={practiceFirmName(name)} />;
}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// CW-46 pilot wording, invite-to-paid fold scan (23 Dec): each practice line left on a page a pilot firm opens has a
// pilot alternative chosen by the pilot fact. The practice text stays for practice and rehearsal.
const read = (path: string) => readFileSync(join(process.cwd(), "app", path), "utf8");
const cases: Array<[string, string, string]> = [
  ["(designed)/jobs-screens.tsx", "The checks come from this job’s practice records.", "pilotModeNow() ? \"The checks come from this job’s own records.\""],
  ["(designed)/jobs-screens.tsx", "These figures come from this job’s practice records.", "pilotModeNow() ? \"These figures come from this job’s own records.\""],
  ["(designed)/jobs-screens.tsx", "Use a job available to this practice session.", "pilotModeNow() ? \"You can't open this job. It may belong to another firm or have been removed, or your sign-in may have ended.\""],
  ["(designed)/jobs/[id]/review/focused-review.tsx", "Use a job available to this practice session.", "pilotModeNow() ? \"You can't open this job. It may belong to another firm or have been removed, or your sign-in may have ended.\""],
  ["ui/workspace-shell.tsx", "Use a job available to this practice session.", "pilot ? \"You can't open this job. It may belong to another firm or have been removed, or your sign-in may have ended.\""],
  ["(designed)/designed-ui.tsx", "\"Your practice workspace\"", "pilotModeNow() ? \"Your firm\""],
  ["ui/decision-inbox.tsx", "Deterministic checks · synthetic data", "pilotModeNow() ? \"Deterministic checks\""],
  ["(designed)/home-screens.tsx", " in this practice.", "pilotModeNow() ? \".\""],
  ["ui/jobguard-app.tsx", "const referenceWalk=`Practice decorating.", "pilotModeNow()?referenceWalk.replace(/^Practice decorating\\. /u,\"For example: \")"],
];
describe("CW-46 pilot wording: leftover practice lines have a pilot alternative", () => {
  for (const [file, practice, pilot] of cases) it(`${file}: ${practice.slice(0, 40)}`, () => {
    const source = read(file);
    expect(source).toContain(practice);
    expect(source).toContain(pilot);
  });
});

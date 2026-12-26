import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PILOT_EXTRAS_NOTE } from "./job-variations";

// CW-47: a pilot customer agrees each extra by its own link, so the panel never calls agreement a practice acceptance there.
it("CW-47: in the pilot the extras panel explains customer agreement in plain words", () => {
  expect(PILOT_EXTRAS_NOTE).toContain("through the link you sent");
  expect(PILOT_EXTRAS_NOTE).not.toMatch(/practice|synthetic|made-up|authenticated/iu);
  const source = readFileSync(join(process.cwd(), "app/ui/job-variations.tsx"), "utf8");
  expect(source).toContain("<p>{pilotModeNow()?PILOT_EXTRAS_NOTE:ATT}</p>");
});

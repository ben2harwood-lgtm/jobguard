import { expect, it } from "vitest";
import type { Pool } from "pg";
import { proofApplicationFor } from "./select-proof-application.js";
import { ProofApplication } from "./proof.application.js";
import { V2ProofApplication } from "./v2-proof.application.js";

it("picks V2's proof application on the local V2 stack and main's everywhere else", () => {
  const pool = {} as Pool;
  expect(proofApplicationFor(pool, "s", { JOBGUARD_LOCAL_V2: "1" })).toBeInstanceOf(V2ProofApplication);
  expect(proofApplicationFor(pool, "s", {})).toBeInstanceOf(ProofApplication);
  expect(proofApplicationFor(pool, "s", { JOBGUARD_LOCAL_V2: "0" })).toBeInstanceOf(ProofApplication);
});

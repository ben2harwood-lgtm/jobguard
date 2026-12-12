import { describe, expect, it } from "vitest";
import { proofCommandV1, v2ProofCommandV1 } from "./contracts.js";

// #1386 desktop Codex P2: main files an upload under the stage's required type, so the generated certificate is a V2
// fixture only; main refuses it and keeps its two photos.
describe("H1 PR-03 proof command fixtures", () => {
  const select = (fixture: string) => ({ version: "practice-proof-command.v1", action: "select_generated",
    commandId: "11111111-1111-4111-8111-111111111111", scopeItemId: "22222222-2222-4222-8222-222222222222", fixture });
  it("main refuses the generated certificate", () => {
    expect(proofCommandV1.safeParse(select("electrical-certificate")).success).toBe(false);
    expect(proofCommandV1.safeParse(select("completion-photo")).success).toBe(true);
    expect(proofCommandV1.safeParse(select("j3-drainage-photo")).success).toBe(true);
  });
  it("V2 accepts it", () => {
    expect(v2ProofCommandV1.safeParse(select("electrical-certificate")).success).toBe(true);
  });
});

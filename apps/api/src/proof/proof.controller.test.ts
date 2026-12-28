// H1 PR-06 (AUTH-1 desktop Codex P2): on the local V2 stack the Nest proof endpoint goes through the V2 proof path,
// as the Next route does, so a direct API call can't reach main's legacy proof writes. Elsewhere it is unchanged.
import type { Pool } from "pg";
import { HttpException } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProofApplication } from "./proof.application.js";
import { ProofController } from "./proof.controller.js";
import { V2ProofApplication, V2ProofError } from "./v2-proof.application.js";

const jobId = "18000000-0000-4000-8000-000000000001";
const cookie = "jg_session=practice-session";
const pool = {} as Pool;

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("H1 PR-06 Nest proof endpoint", () => {
  it("uses the V2 proof path on the local V2 stack, for reads and commands", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    const v2Get = vi.spyOn(V2ProofApplication.prototype, "get").mockResolvedValue({ via: "v2" } as never);
    const v2Command = vi.spyOn(V2ProofApplication.prototype, "command").mockResolvedValue({ via: "v2" } as never);
    const legacyGet = vi.spyOn(ProofApplication.prototype, "get");
    const legacyCommand = vi.spyOn(ProofApplication.prototype, "command");
    const controller = new ProofController(pool);
    expect(await controller.get(jobId, cookie)).toEqual({ via: "v2" });
    expect(await controller.post(jobId, { action: "select_generated" }, cookie)).toEqual({ via: "v2" });
    expect(v2Get).toHaveBeenCalledWith(jobId);
    expect(v2Command).toHaveBeenCalledWith(jobId, { action: "select_generated" });
    expect(legacyGet).not.toHaveBeenCalled();
    expect(legacyCommand).not.toHaveBeenCalled();
  });

  it("answers a V2 refusal as a 409 with its code and words, as the Next route does", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.spyOn(V2ProofApplication.prototype, "command").mockRejectedValue(new V2ProofError("V2_PROOF_ALREADY_CHECKED"));
    const refused = await new ProofController(pool).post(jobId, {}, cookie).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HttpException);
    expect((refused as HttpException).getStatus()).toBe(409);
    expect((refused as HttpException).getResponse()).toEqual({ code: "V2_PROOF_ALREADY_CHECKED",
      message: new V2ProofError("V2_PROOF_ALREADY_CHECKED").message });
  });

  it("keeps main's proof path everywhere else", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "");
    const legacy = vi.spyOn(ProofApplication.prototype, "get").mockResolvedValue({ via: "main" } as never);
    const v2 = vi.spyOn(V2ProofApplication.prototype, "get");
    expect(await new ProofController(pool).get(jobId, cookie)).toEqual({ via: "main" });
    expect(legacy).toHaveBeenCalledWith(jobId);
    expect(v2).not.toHaveBeenCalled();
  });
});

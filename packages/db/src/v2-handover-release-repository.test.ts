import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { generatePracticePng } from "./practice-proof-image.js";
import { HandoverReleaseRepository, handoverLinkTokenHash } from "./v2-handover-release-repository.js";

const token = "a".repeat(43);
const original = generatePracticePng("j3-drainage-photo");
const snag = {
  content_type: "image/png", bytes: null, size_bytes: original.length,
  digest: createHash("sha256").update(original).digest("hex"),
  snag_version: "synthetic-snag-j3-drainage-photo", snag_key: "practice/snag",
};

describe("HO-01 customer photo lookup", () => {
  it("uses the link hash and ordinal, validates the snag original and omits private PNG text", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [snag] });
    const repo = new HandoverReleaseRepository({ query } as unknown as Pool);
    const photo = await repo.photo({ token, position: "2" });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("app.v2_handover_link_photo"), [handoverLinkTokenHash(token), 2]);
    expect(original.toString("latin1")).toContain("£500");
    expect(photo).toEqual({ contentType: "image/png", bytes: generatePracticePng("completion-photo") });
  });

  it.each([null, { ...snag, digest: "0".repeat(64) }, { ...snag, size_bytes: 1 }, { ...snag, snag_version: "missing" }])
    ("refuses unavailable or mismatched photos (%#)", async row => {
      const query = vi.fn().mockResolvedValue({ rows: row ? [row] : [] });
      const repo = new HandoverReleaseRepository({ query } as unknown as Pool);
      await expect(repo.photo({ token, position: "1" })).rejects.toMatchObject({ code: "HANDOVER_LINK_REFUSED" });
    });

  it("rejects invalid or extra selectors before querying", async () => {
    const query = vi.fn();
    const repo = new HandoverReleaseRepository({ query } as unknown as Pool);
    for (const params of [{ token: "short", position: "1" }, { token, position: "1", jobId: "other" },
      ...["0", "01", "201", "-1", "1.5", "other"].map(position => ({ token, position }))])
      await expect(repo.photo(params)).rejects.toMatchObject({ code: "HANDOVER_LINK_REFUSED" });
    expect(query).not.toHaveBeenCalled();
  });
});

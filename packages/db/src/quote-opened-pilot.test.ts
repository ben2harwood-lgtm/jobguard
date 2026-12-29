import { afterEach, expect, it, vi } from "vitest";
import { QuoteAcceptanceRepository } from "./acceptance-repository.js";

vi.mock("./tenant-context.js", async original => ({
  ...await original<typeof import("./tenant-context.js")>(),
  withTenant: (pool: unknown, _context: unknown, read: (db: unknown) => unknown) => read({ $client: pool }),
}));

afterEach(() => vi.unstubAllEnvs());

it("reads the pilot document's opening without requiring a practice profile, only in V2", async () => {
  vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  const opened = new Date("2026-12-28T09:27:00Z");
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("to_regprocedure")) return { rows: [{ present: true }] };
    if (sql.includes("current_firm_profile_key")) return { rows: [{ key: "firm:pilot" }] };
    if (sql.includes("FROM app.job ")) return { rows: [{ status: "quoting", revision: 1 }] };
    if (sql.includes("FROM app.quote_document_version")) return { rows: [{ id: "document" }] };
    if (sql.includes("v2_quote_opened_at")) return { rows: [{ opened_at: opened }] };
    return { rows: [] };
  });
  const repo = new QuoteAcceptanceRepository({ query } as never);
  const context = { tenantId: "tenant" } as never;
  vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
  expect(await repo.view(context, "job")).not.toHaveProperty("openedAt");
  expect(query.mock.calls.some(([sql]) => sql.includes("v2_quote_opened_at"))).toBe(false);
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  expect((await repo.view(context, "job")).openedAt).toBe(opened.toISOString());
  expect(query).toHaveBeenCalledWith(expect.stringContaining("v2_quote_opened_at"), ["job", "document"]);
});

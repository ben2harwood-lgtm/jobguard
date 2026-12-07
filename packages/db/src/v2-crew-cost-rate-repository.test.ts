import { describe, expect, it } from "vitest";
import { currentCrewDayRates } from "./v2-crew-cost-rate-repository.js";

describe("currentCrewDayRates", () => {
  const ana = "0f8b8a52-6c1e-4d55-9a0e-3a3f5c0d1e21";

  it("asks only for crew record ids, so a non-UUID plan assignee is unrated rather than a cast error", async () => {
    const asked: unknown[][] = [];
    const client = { query: async (_sql: string, values: unknown[]) => { asked.push(values); return { rows: [{ crew_id: ana, pence: "18050" }] }; } };
    const rates = await currentCrewDayRates(client as never, [ana, "ana", "crew:legacy-1"]);
    expect(asked).toEqual([[[ana]]]);
    expect([...rates]).toEqual([[ana, "18050"]]);
  });

  it("does not query when no assignee is a crew record id", async () => {
    let queried = false;
    const client = { query: async () => { queried = true; return { rows: [] }; } };
    expect((await currentCrewDayRates(client as never, ["ana", ""])).size).toBe(0);
    expect(queried).toBe(false);
  });
});

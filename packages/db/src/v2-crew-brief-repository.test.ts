import { expect, it, vi } from "vitest";
import { CrewBriefRepository } from "./v2-crew-brief-repository.js";

vi.mock("./practice-session.js", () => ({ PracticeAccessError: Error }));

it("B-06 takes the job's shared draft lock before choosing the latest brief", async () => {
  let locked = false;
  const client = { async query(sql: string, values: unknown[]) {
    if (sql.includes("app.quote_draft") && sql.includes("FOR SHARE")) {
      expect(values).toEqual(["tenant", "job"]);
      locked = true;
    }
    if (sql.includes("FROM app.v2_crew_brief b")) expect(locked).toBe(true);
    return { rowCount: 1, rows: [] };
  } };
  const briefs = new CrewBriefRepository({} as never);
  await expect(briefs.readOn(client as never, "tenant", "job", null)).resolves.toEqual([]);
  expect(locked).toBe(true);
});

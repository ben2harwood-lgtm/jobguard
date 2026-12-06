import { describe, expect, it } from "vitest";
import { isCrewListView } from "./crew-lists";

const jobId = "00000000-0000-4000-8000-000000000001";
const view = { version: "v2-crew-day-lists.v1", jobId, workday: "2026-12-11", calendar: "known", due: true,
  crews: [{ crewId: "00000000-0000-4000-8000-0000000000c1", displayName: "Tia Fictional", taskCount: 2, state: "sent",
    sentAt: "2026-12-10T18:00:00.000Z" }] };

describe("V2-E8 Crew lists card", () => {
  it("shows only a versioned view for the job asked about", () => {
    expect(isCrewListView(view, jobId)).toBe(true);
    expect(isCrewListView(view, "00000000-0000-4000-8000-000000000002")).toBe(false);
    expect(isCrewListView({ ...view, version: "v2-crew-day-lists.v0" }, jobId)).toBe(false);
    expect(isCrewListView({ ...view, due: "yes" }, jobId)).toBe(false);
    expect(isCrewListView({ ...view, crews: [{ ...view.crews[0], state: "queued" }] }, jobId)).toBe(false);
    expect(isCrewListView({ ...view, crews: [{ ...view.crews[0], taskCount: 1.5 }] }, jobId)).toBe(false);
    expect(isCrewListView(null, jobId)).toBe(false);
  });
});

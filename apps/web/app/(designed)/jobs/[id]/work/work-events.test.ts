import { describe, expect, it } from "vitest";
import { MEASUREMENT_SAVED, isMeasurementSavedFor, measurementSavedEvent } from "./work-events";

const jobId = "00000000-0000-4000-8000-000000000001";
const otherJob = "00000000-0000-4000-8000-000000000002";

describe("V2-D5B Materials refresh after a confirmed measurement", () => {
  it("refreshes only for a measurement saved on the job on screen", () => {
    expect(isMeasurementSavedFor(measurementSavedEvent(jobId), jobId)).toBe(true);
    expect(isMeasurementSavedFor(measurementSavedEvent(otherJob), jobId)).toBe(false);
  });
  it("ignores other events and a save event without a job", () => {
    expect(isMeasurementSavedFor(new CustomEvent("jobguard:something-else", { detail: { jobId } }), jobId)).toBe(false);
    expect(isMeasurementSavedFor(new CustomEvent(MEASUREMENT_SAVED), jobId)).toBe(false);
    expect(isMeasurementSavedFor(new CustomEvent(MEASUREMENT_SAVED, { detail: null }), jobId)).toBe(false);
  });
});

// A confirmed measurement changes the quantities the Materials card shows,
// so the Measurements card announces each save on the window for that job.
export const MEASUREMENT_SAVED = "jobguard:v2-measurement-saved";
export type MeasurementSavedDetail = { jobId: string };

export function measurementSavedEvent(jobId: string) {
  return new CustomEvent<MeasurementSavedDetail>(MEASUREMENT_SAVED, { detail: { jobId } });
}

export function announceMeasurementSaved(jobId: string) {
  window.dispatchEvent(measurementSavedEvent(jobId));
}

// Only a save for the job on screen refreshes its materials.
export function isMeasurementSavedFor(event: Event, jobId: string) {
  return event.type === MEASUREMENT_SAVED && (event as CustomEvent<Partial<MeasurementSavedDetail> | null>).detail?.jobId === jobId;
}

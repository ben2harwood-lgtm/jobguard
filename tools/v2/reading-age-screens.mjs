// CW-20: the screens the reading-age check scores, and what counts as being on one. Pure, so tools/reading-age.test.mjs
// checks it without a running stack.

/**
 * The key builder screens on the seeded practice job (CW-18a's list). Extras and Final account, the other two of the
 * 12, only show once a job has started on site; the seeded job is accepted but not started. They join when the seed
 * gives a started job.
 */
export const SCREENS = [
  { name: "Today", path: () => "/today" },
  { name: "New quote", path: () => "/jobs/new" },
  // The seeded job is accepted, so its check screen moves on to Work. This one is scored on a draft the test makes.
  { name: "Check my draft", path: job => `/jobs/${job}/review`, draft: true },
  { name: "Job overview", path: job => `/jobs/${job}/overview` },
  { name: "Work", path: job => `/jobs/${job}/work` },
  { name: "Money", path: job => `/jobs/${job}/money` },
  { name: "Friday update", path: job => `/jobs/${job}/friday-update` },
  { name: "Records", path: job => `/jobs/${job}/records` },
  { name: "More", path: () => "/more" },
  { name: "Your prices", path: () => "/prices" },
];

/** Whether the browser is on the screen that was asked for, not a sign-in page or a screen it was sent on to. */
export function onScreen(screen, job, pathname) {
  return pathname === screen.path(job).split("#")[0];
}

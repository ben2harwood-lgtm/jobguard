// CW-36a: which screens the big-text check measures and what counts as being on one. Pure, so
// tools/big-text.test.mjs checks it without a running stack.

export const SCREENS = [
  { name: "Today", path: () => "/today", button: true },
  { name: "New quote", path: () => "/jobs/new", button: true },
  // The seeded job is accepted, so its check screen moves on to Work. This one is measured on a draft the test makes.
  { name: "Check my draft", path: job => `/jobs/${job}/review`, draft: true, button: true },
  { name: "Job overview", path: job => `/jobs/${job}/overview`, button: true },
  { name: "Work", path: job => `/jobs/${job}/work`, button: true },
  { name: "Money", path: job => `/jobs/${job}/money`, button: true },
  { name: "Friday update", path: job => `/jobs/${job}/friday-update`, button: true },
  { name: "More", path: () => "/more", button: false },
  { name: "Your prices", path: () => "/prices", button: true },
];

/** Whether the browser is on the screen that was asked for, not a sign-in page or a screen it was sent on to. */
export function onScreen(screen, job, pathname) {
  return pathname === screen.path(job);
}

/** Why a screen showing `count` main buttons is wrong, or null. */
export function missingButton(screen, count) {
  return screen.button && count === 0 ? `${screen.name} shows no main button` : null;
}

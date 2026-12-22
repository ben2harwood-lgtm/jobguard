// Raises one GitHub issue when finished work is waiting but nothing has landed on v2/main for
// 6 hours, reminds every 6 hours while that lasts, and closes the issue once something lands.
// Assigning the issue to the repository owner is what sends the phone or email alert.
// It runs on GitHub, not in an AI session, so it still works when AI allowances run out.
import { pathToFileURL } from "node:url";

export const BASE = "v2/main";
export const STALL_HOURS = 6;
export const REMINDER_HOURS = 6;
export const OPEN_LIMIT = 25;
export const UNTOUCHED_DAYS = 7;
export const MARKER = "<!-- jobguard-stall-alarm:v1 -->";
export const BOT = "github-actions[bot]";

const HOUR = 3_600_000;
const hoursBetween = (from, to) => (to - Date.parse(from)) / HOUR;

export function lastLanding(closedPulls) {
  const times = closedPulls.map((pull) => pull.merged_at).filter(Boolean).sort();
  if (!times.length) throw new Error(`No merged pull request found for ${BASE}, so the time of the last landing is unknown.`);
  return times.at(-1);
}

/** A stall needs both: nothing landed for 6 hours, and a ready pull request at least 6 hours old. */
export function assess({ now, openPulls, lastLandedAt }) {
  const ready = openPulls.filter((pull) => !pull.draft);
  const waiting = ready.filter((pull) => hoursBetween(pull.created_at, now) >= STALL_HOURS);
  const quietHours = hoursBetween(lastLandedAt, now);
  return {
    stalled: quietHours >= STALL_HOURS && waiting.length > 0,
    quietHours,
    lastLandedAt,
    open: openPulls.length,
    ready: ready.length,
    untouched: openPulls.filter((pull) => hoursBetween(pull.updated_at, now) >= UNTOUCHED_DAYS * 24).map((pull) => pull.number).sort((a, b) => a - b),
  };
}

/** Our open alarm only: anyone can open an issue on a public repository, so the author must be the bot. */
export function findAlarm(issues) {
  return issues.find((issue) => !issue.pull_request && issue.user?.login === BOT && issue.body?.includes(MARKER)) ?? null;
}

export function nextAction(state, alarm, now) {
  if (!state.stalled) return alarm ? "close" : "none";
  if (!alarm) return "open";
  return hoursBetween(alarm.updated_at, now) >= REMINDER_HOURS ? "remind" : "none";
}

export function summary(state) {
  const lines = [
    `Nothing has landed for ${Math.floor(state.quietHours)} hours. The last landing was at ${state.lastLandedAt}.`,
    `${state.ready} finished changes are waiting, out of ${state.open} open${state.open > OPEN_LIMIT ? ` (the limit is ${OPEN_LIMIT}, so one builder should only be landing work)` : ""}.`,
  ];
  if (state.untouched.length) {
    lines.push(`Untouched for ${UNTOUCHED_DAYS} days, so each needs an owner or closing: ${state.untouched.map((number) => `#${number}`).join(", ")}.`);
  }
  return lines.join("\n\n");
}

function client({ GITHUB_REPOSITORY, GITHUB_TOKEN }) {
  return async (method, path, body) => {
    const response = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/${path}`, {
      method,
      headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} ${path} failed: ${response.status} ${await response.text()}`);
    return response.json();
  };
}

async function allPages(api, path) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const batch = await api("GET", `${path}&per_page=100&page=${page}`);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

export async function run({ api, owner, now, dryRun = false }) {
  const base = encodeURIComponent(BASE);
  const openPulls = await allPages(api, `pulls?state=open&base=${base}`);
  const closedPulls = await api("GET", `pulls?state=closed&base=${base}&sort=updated&direction=desc&per_page=100`);
  const state = assess({ now, openPulls, lastLandedAt: lastLanding(closedPulls) });
  // Read every open issue and match the author here: a server-side filter that missed our issue would open a new one every hour.
  const alarm = findAlarm(await allPages(api, "issues?state=open"));
  const action = nextAction(state, alarm, now);
  if (dryRun) return { action, state };
  if (action === "open") {
    await api("POST", "issues", {
      title: `Building has stalled: nothing landed for ${Math.floor(state.quietHours)} hours`,
      body: `${MARKER}\n${summary(state)}\n\nThis closes itself when something lands.`,
      assignees: [owner],
    });
  } else if (action === "remind") {
    await api("POST", `issues/${alarm.number}/comments`, { body: `Still stalled. ${summary(state)}` });
  } else if (action === "close") {
    await api("POST", `issues/${alarm.number}/comments`, { body: `Moving again. The last landing was at ${state.lastLandedAt}.` });
    await api("PATCH", `issues/${alarm.number}`, { state: "closed" });
  }
  return { action, state };
}

async function main() {
  const { GITHUB_REPOSITORY_OWNER: owner, DRY_RUN } = process.env;
  const { action, state } = await run({ api: client(process.env), owner, now: Date.now(), dryRun: DRY_RUN === "true" });
  console.log(`Action: ${action}${DRY_RUN === "true" ? " (dry run, nothing written)" : ""}\n${summary(state)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

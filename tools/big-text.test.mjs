// CW-36a: the big-text check can't pass while looking at the wrong screen, or at a screen that lost its main button.
import assert from "node:assert/strict";
import { test } from "node:test";
import { missingButton, onScreen, SCREENS } from "./v2/big-text.mjs";

const named = name => SCREENS.find(screen => screen.name === name);

test("CW-36a Check my draft is only measured on the check screen of a draft job", () => {
  const screen = named("Check my draft");
  assert.equal(screen.draft, true, "it needs a draft job: the seeded job is accepted and moves on to Work");
  assert.equal(onScreen(screen, "j1", "/jobs/j1/review"), true);
  assert.equal(onScreen(screen, "j1", "/jobs/j1/work"), false);
});

test("CW-36a a screen that has a main button fails without it", () => {
  assert.match(missingButton(named("Check my draft"), 0), /Check my draft/u);
  assert.equal(missingButton(named("Check my draft"), 1), null);
});

test("CW-36a every screen says whether it has a main button", () => {
  for (const screen of SCREENS) assert.equal(typeof screen.button, "boolean", screen.name);
});

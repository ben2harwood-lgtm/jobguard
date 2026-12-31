import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { currentHireTaskLinks, droppedHireTasks, isHireTaskLinked, toggleHireTask } from "./v2-hire-links";

const old = { quoteRevisionId: "rev-1", scopeItemId: "scope-a", templateTaskKey: "tile" };
const current = { ...old, quoteRevisionId: "rev-2" };
const other = { quoteRevisionId: "rev-2", scopeItemId: "scope-b", templateTaskKey: "paint" };
const third = { quoteRevisionId: "rev-2", scopeItemId: "scope-c", templateTaskKey: "plaster" };
const dropped = { quoteRevisionId: "rev-1", scopeItemId: "scope-gone", templateTaskKey: "demolish" };

describe("V2-K8 hire task links across quote revisions", () => {
  it("shows a task linked on an older revision as linked on the current plan", () => {
    expect(isHireTaskLinked([old], current)).toBe(true);
    expect(isHireTaskLinked([old], other)).toBe(false);
  });
  it("unticking removes the older revision's link, so it stops driving reminders", () => {
    expect(toggleHireTask([old, other], current, false)).toEqual([other]);
  });
  it("ticking replaces the older link with the current task instead of adding a second", () => {
    expect(toggleHireTask([old], current, true)).toEqual([current]);
    expect(toggleHireTask([], current, true)).toEqual([current]);
  });
});

describe("HI-01: hire links to tasks dropped from the plan can be removed", () => {
  it("identifies links whose task is no longer on the current plan", () => {
    expect(droppedHireTasks([old, dropped], [current, other])).toEqual([dropped]);
    expect(droppedHireTasks([old], [current])).toEqual([]);
    expect(droppedHireTasks([dropped], [])).toEqual([dropped]);
  });

  it("currentHireTaskLinks removes dropped links and keeps live links with the current plan's identity", () => {
    const offered = [{ ...current, title: "Tiling" }, { ...other, title: "Painting" }];
    expect(currentHireTaskLinks([dropped, old], offered)).toEqual([current]);
    expect(currentHireTaskLinks([dropped], offered)).toEqual([]);
    expect(currentHireTaskLinks([dropped], [])).toEqual([]);
  });

  it("toggleHireTask prunes dropped links when offered tasks are given, so relinking does not send them back", () => {
    const offered = [{ ...other, title: "Painting" }, { ...third, title: "Plastering" }];
    // Relinking to another task drops the stale link instead of failing HIRE_TASK_NOT_FOUND.
    expect(toggleHireTask([dropped], offered[0]!, true, offered)).toEqual([other]);
    // Unticking a remaining linked task also drops the stale link, leaving an empty list.
    expect(toggleHireTask([dropped, other], offered[0]!, false, offered)).toEqual([]);
    // Adding a second current task keeps the first live task and drops the stale one.
    expect(toggleHireTask([dropped, other], offered[1]!, true, offered)).toEqual([other, third]);
  });

  it("wires V2HireItems to prune dropped links on toggle, offer a remove control, and reload on HIRE_TASK_NOT_FOUND", async () => {
    const source = await readFile("app/ui/v2-hire-items.tsx", "utf8");
    expect(source).toContain("droppedHireTasks(item.tasks, view.tasks)");
    expect(source).toContain("currentHireTaskLinks(item.tasks, view.tasks)");
    expect(source).toContain("toggleHireTask(item.tasks, task, event.target.checked, view.tasks)");
    expect(source).toContain('body.code === "HIRE_TASK_NOT_FOUND"');
  });
});

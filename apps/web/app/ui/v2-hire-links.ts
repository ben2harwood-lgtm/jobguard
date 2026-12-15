import type { HireTask } from "@jobguard/api/workspace";

/** A plan task keeps its scope item and task key across quote revisions; the revision id does not. */
export const hireTaskKey = (task: Pick<HireTask, "scopeItemId" | "templateTaskKey">) => `${task.scopeItemId}/${task.templateTaskKey}`;

const hireLink = ({ quoteRevisionId, scopeItemId, templateTaskKey }: HireTask): HireTask =>
  ({ quoteRevisionId, scopeItemId, templateTaskKey });

export function isHireTaskLinked(links: readonly HireTask[], task: HireTask) {
  return links.some(link => hireTaskKey(link) === hireTaskKey(task));
}

/** Links whose task is no longer in the current plan. */
export function droppedHireTasks(links: readonly HireTask[], offered: readonly HireTask[]): HireTask[] {
  const current = new Set(offered.map(hireTaskKey));
  return links.filter(link => !current.has(hireTaskKey(link)));
}

/** Keeps only links whose task is still in the current plan, using that plan's revision id. */
export function currentHireTaskLinks(links: readonly HireTask[], offered: readonly HireTask[]): HireTask[] {
  return offered.filter(task => isHireTaskLinked(links, task)).map(hireLink);
}

/** Ticking links the current plan's task; unticking removes every link to that task, from any revision.
 *  When the current plan's offered tasks are supplied, links to dropped tasks are pruned so relinking succeeds. */
export function toggleHireTask(
  links: readonly HireTask[],
  task: HireTask,
  checked: boolean,
  offered?: readonly HireTask[],
): HireTask[] {
  const base = offered ? currentHireTaskLinks(links, offered) : links;
  const others = base.filter(link => hireTaskKey(link) !== hireTaskKey(task));
  return checked ? [...others, hireLink(task)] : others;
}

import React from "react";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { officePlaces } from "../places";
import { ChecksView, jobChecks, loadOrders } from "./checks/checks";
import { setupGroups } from "./groups";

const app = join(process.cwd(), "app");
const linked = setupGroups.flatMap(group => group.rows.flatMap(row => row.href ? [row.href] : []));
it("keeps every link the placeholder had, and links only screens that exist", () => {
  for (const { href } of officePlaces.find(place => place.label === "Setup")!.links) expect(linked).toContain(href);
  for (const href of linked) expect(existsSync(join(app, href, "page.tsx")), href).toBe(true);
});
it("gives every one-job screen a way in, bar billing which the work order opens", () => {
  const screens = readdirSync(join(app, "contractor/jobs/[id]")).filter(name => name !== "billing").sort();
  // Each older one-job screen and the office screen that replaces it.
  const office: Record<string, string> = { "bundle-check": "order-check", "completion-observations": "completion", "materials-issues": "materials", "office-signals": "office-matches", "possible-extras": "possible-extras" };
  expect(jobChecks("j").map(row => row.href)).toEqual(expect.arrayContaining(screens.map(screen => `/office/jobs/j/${office[screen]}`)));
  expect(jobChecks("j")).toHaveLength(screens.length);
  for (const { href } of jobChecks("j")) expect(existsSync(join(app, href.replace("/j/", "/[id]/"), "page.tsx")), href).toBe(true);
});
it("asks which job first, and says so when the jobs can't be read", async () => {
  const view = (orders: Parameters<typeof ChecksView>[0]["orders"], chosen = "") => renderToStaticMarkup(<ChecksView orders={orders} chosen={chosen} onChoose={() => {}} onRetry={() => {}}/>);
  const orders = [{ id: "o", jobId: "j", reference: "WO-1", clientName: "Fictional client" }];
  expect(view(orders)).toContain("Which job?");
  expect(view(orders)).not.toContain("/contractor/jobs/");
  expect(view(orders, "j")).toContain('href="/office/jobs/j/office-matches"');
  expect(view(orders)).not.toContain("latest 200");
  expect(view(Array.from({ length: 200 }, (_, i) => ({ ...orders[0]!, id: `o${i}` })))).toContain("Showing the latest 200 orders.");
  expect(view(null)).toContain("Your jobs didn&#x27;t load.");
  expect(await loadOrders(vi.fn(async () => new Response("{}", { status: 403 })) as unknown as typeof fetch)).toBeNull();
});

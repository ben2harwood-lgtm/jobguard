import React from "react";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { officePlaces } from "../places";
import { reportGroups } from "./groups";
import Page from "./page";

const rows = reportGroups.flatMap(group => group.rows);
it("keeps every link the placeholder had, and links only screens that exist", () => {
  const linked = rows.flatMap(row => row.href ? [row.href] : []);
  for (const { href } of officePlaces.find(place => place.label === "Reports")!.links) expect(linked).toContain(href);
  for (const href of linked) expect(existsSync(join(process.cwd(), "app", href, "page.tsx")), href).toBe(true);
});
it("says Coming for what isn't built, and that row is not a link", () => {
  const html = renderToStaticMarkup(<Page/>);
  expect(html.match(/>Coming</g)).toHaveLength(2);
  expect(html.match(/<a /g)).toHaveLength(rows.filter(row => row.href).length);
});

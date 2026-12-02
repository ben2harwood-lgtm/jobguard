import * as React from "react";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceShell } from "./workspace-shell";
import { ReviewProposal } from "./review-proposal";
import type { CaptureWorkspaceResponse } from "@jobguard/api/capture-contracts";

const state = vi.hoisted(() => ({ values: [] as unknown[] }));
vi.mock("react", async original => ({
  ...await original<typeof React>(),
  useState: () => [state.values.shift(), vi.fn()],
  useRef: (current: unknown) => ({ current }),
  useCallback: (fn: unknown) => fn,
  useEffect: () => undefined,
}));
afterEach(() => vi.unstubAllGlobals());

function links(node: React.ReactNode): React.ReactElement<{ href: string; className?: string; children: React.ReactNode }>[] {
  if (Array.isArray(node)) return node.flatMap(links);
  if (!React.isValidElement<{ href?: string; children?: React.ReactNode }>(node)) return [];
  return [
    ...(node.props.href ? [node as React.ReactElement<{ href: string; className?: string; children: React.ReactNode }>] : []),
    ...links(node.props.children),
  ];
}

it.each([null, "forbidden", "unavailable"])("Work links return to Jobs (%s)", error => {
  vi.stubGlobal("React", React);
  const jobId = "11111111-1111-4111-8111-111111111111";
  state.values = [error ? null : { id: jobId, title: "Practice job", status: "live", revision: 1 }, null, error, false, ""];
  const rendered = links(WorkspaceShell({ jobId }));
  expect(rendered.some(link => link.props.href === "/classic")).toBe(false);
  const back = rendered.find(link => link.props.children === (error ? "Back to Jobs" : "← Jobs"));
  expect(back?.props.href).toBe("/jobs");
});

it("hides the workspace's own Jobs link by class only inside the designed shell", () => {
  vi.stubGlobal("React", React);
  const jobId = "11111111-1111-4111-8111-111111111111";
  state.values = [{ id: jobId, title: "Practice job", status: "live", revision: 1 }, null, null, false, ""];
  const back = links(WorkspaceShell({ jobId })).find(link => link.props.children === "← Jobs");
  expect(back?.props.href).toBe("/jobs");
  expect(back?.props.className).toBe("workspace-back");
  const css = readFileSync("app/(designed)/design-fit.css", "utf8");
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{}]+)\{([^{}]+)\}/gu)].filter(([, selector]) => selector?.includes("workspace-back"));
  expect(rules.map(([, selector, body]) => [selector?.trim(), body?.trim()])).toEqual([
    ['.jgd .jgd-legacy.jgd-legacy .workspace-page>a.workspace-back', "display:none"],
  ]);
  expect(css).not.toContain('.workspace-page>a[href="/classic"]');
});

function reviews(node: React.ReactNode): React.ReactElement<React.ComponentProps<typeof ReviewProposal>>[] {
  if (Array.isArray(node)) return node.flatMap(reviews);
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return [];
  if (node.type === ReviewProposal) return [node as React.ReactElement<React.ComponentProps<typeof ReviewProposal>>];
  return reviews(node.props.children);
}

it.each(["draft", "live"] as const)("Work review back returns to Jobs without classic navigation (%s)", status => {
  vi.stubGlobal("React", React);
  const assign = vi.fn();
  vi.stubGlobal("location", { assign });
  const jobId = "11111111-1111-4111-8111-111111111111";
  const capture: CaptureWorkspaceResponse = {
    version: 1, environment: "synthetic_demo", jobId,
    captureId: jobId, proposalId: jobId, reviewId: jobId, status,
    source: { text: "Practice job", kind: "text", version: 1, acquisition: null, audioByteLength: 0 },
    proposal: { title: "Practice job", lines: [], questions: [] }, review: null,
  };
  state.values = [null, capture, null, false, ""];
  const tree = WorkspaceShell({ jobId });
  expect(links(tree).some(link => link.props.href === "/classic")).toBe(false);
  const rendered = reviews(tree);
  expect(rendered).toHaveLength(1);
  rendered[0]!.props.back();
  expect(assign).not.toHaveBeenCalledWith("/classic");
  expect(assign).toHaveBeenCalledExactlyOnceWith("/jobs");
});

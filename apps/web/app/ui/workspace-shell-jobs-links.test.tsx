import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceShell } from "./workspace-shell";

const state = vi.hoisted(() => ({ values: [] as unknown[] }));
vi.mock("react", async original => ({
  ...await original<typeof React>(),
  useState: () => [state.values.shift(), vi.fn()],
  useRef: (current: unknown) => ({ current }),
  useCallback: (fn: unknown) => fn,
  useEffect: () => undefined,
}));
afterEach(() => vi.unstubAllGlobals());

function links(node: React.ReactNode): React.ReactElement<{ href: string; children: React.ReactNode }>[] {
  if (Array.isArray(node)) return node.flatMap(links);
  if (!React.isValidElement<{ href?: string; children?: React.ReactNode }>(node)) return [];
  return [
    ...(node.props.href ? [node as React.ReactElement<{ href: string; children: React.ReactNode }>] : []),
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

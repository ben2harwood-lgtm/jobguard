import { afterEach, expect, it, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProofStage, wrongProofFile } from "./proof-stage";
vi.mock("./watchdog-panel", () => ({ useWatchdogActive: () => true }));
afterEach(() => vi.unstubAllGlobals());
it("names the work proof honestly as a practice certificate and preserves the journey controls and identities", () => {
  vi.stubGlobal("React", React);
  const html = renderToStaticMarkup(<ProofStage jobId="11111111-1111-4111-8111-111111111111"/>);
  expect(html).toContain('<h2 id="proof-title">Proof of the work</h2>');
  expect(html).toContain("Practice example: an electrical certificate");
  expect(html).not.toContain("Electrical stage proof");
  expect(html).toContain('id="work-proof"'); expect(html).toContain('aria-labelledby="proof-title"');
  for (const id of ["proof-state", "stage-status", "mandatory-decision-count", "real-external-actions"]) expect(html).toContain(`data-testid="${id}"`);
  for (const label of ["Attach generated practice image", "Check file integrity", "Complete this stage"]) expect(html).toContain(label);
});

// #1386 desktop Codex P2: a builder who attached a photo where the certificate is needed can attach the certificate.
it("lets a mismatched, finished upload be replaced before the stage completes", () => {
  const upload = { id: "u", state: "verified", objectVersionId: "v", evidenceId: "e" };
  expect(wrongProofFile({ ...upload, matchesRequirement: false }, false)).toBe(true);
  expect(wrongProofFile({ ...upload, matchesRequirement: true }, false)).toBe(false);
  expect(wrongProofFile({ ...upload, matchesRequirement: false }, true)).toBe(false);
  expect(wrongProofFile({ ...upload, state: "pending", matchesRequirement: false }, false)).toBe(false);
  expect(wrongProofFile(null, false)).toBe(false);
});

// Q153 (#1382 review P2): drive the real controls. On a V2 job page only the statement answer goes through the close-out
// route; attaching, checking and completing keep main's /proof route. Hooks run outside React here, so the V2 route
// choice comes from this flag in place of the provider.
const proofHooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: { value?: unknown; current?: unknown; deps?: readonly unknown[] }[] = [];
  const effects: (() => void)[] = [];
  return {
    active: false,
    reset() { cursor = 0; slots.length = 0; effects.length = 0; },
    render() { cursor = 0; },
    effects() { while (effects.length) effects.shift()!(); },
    useState(initial: unknown) { const i = cursor++; slots[i] ??= { value: initial }; return [slots[i]!.value, (value: unknown) => {
      slots[i]!.value = typeof value === "function" ? (value as (old: unknown) => unknown)(slots[i]!.value) : value; }]; },
    useRef(initial: unknown) { return slots[cursor++] ??= { current: initial }; },
    useCallback(fn: unknown, deps: readonly unknown[]) { const i = cursor++, old = slots[i];
      if (!old?.deps || !deps.every((v, k) => Object.is(v, old.deps![k]))) slots[i] = { value: fn, deps }; return slots[i]!.value; },
    useEffect(fn: () => void, deps: readonly unknown[]) { const i = cursor++, old = slots[i];
      if (!old?.deps || !deps.every((v, k) => Object.is(v, old.deps![k]))) { slots[i] = { deps }; effects.push(fn); } },
  };
});
vi.mock("react", async original => {
  const actual = await original<typeof React>();
  return { ...actual,
    useState: (initial: unknown) => proofHooks.active ? proofHooks.useState(initial) : actual.useState(initial),
    useRef: (initial: unknown) => proofHooks.active ? proofHooks.useRef(initial) : actual.useRef(initial),
    useCallback: (fn: unknown, deps: readonly unknown[]) => proofHooks.active ? proofHooks.useCallback(fn, deps) : actual.useCallback(fn as never, deps),
    useEffect: (fn: () => void, deps: readonly unknown[]) => proofHooks.active ? proofHooks.useEffect(fn, deps) : actual.useEffect(fn, deps),
  };
});
const proofRoute = vi.hoisted(() => ({ v2: false }));
vi.mock("./close-out-route", async original => ({ ...await original<typeof import("./close-out-route")>(), useV2CloseOut: () => proofRoute.v2 }));

it("Q153: on a V2 job page the statement saves through close-out, and attach, check and complete keep /proof", async () => {
  const jobId = "11111111-1111-4111-8111-111111111111", scopeItemId = "11111111-1111-4111-8111-111111111112";
  const view: Record<string, unknown> = { scopeItemId, mandatoryDecisionCount: 1, canChange: true, requiredEvidenceType: "completion_photo",
    realExternalActions: 0, statement: null, upload: null, completion: null };
  const fetch = vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method !== "POST") return { ok: true, json: async () => view };
    const body = JSON.parse(init.body!);
    if (body.action === "answer_statement") view.statement = { includesElectricalWork: body.includesElectricalWork, membershipId: "m", recordedAt: "t" };
    if (body.action === "select_generated") view.upload = { id: "u", state: "pending", objectVersionId: "o", evidenceId: null };
    if (body.action === "finalize") view.upload = { id: "u", state: "verified", objectVersionId: "o", evidenceId: "e" };
    if (body.action === "complete") view.completion = { id: "c", reviewRequired: false };
    return { ok: true, json: async () => view };
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("React", React);
  proofRoute.v2 = true; proofHooks.active = true;
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  const render = () => { proofHooks.render(); const tree = ProofStage({ jobId }); proofHooks.effects(); return tree; };
  const button = (label: string) => {
    const find = (node: React.ReactNode): React.ReactElement<Record<string, unknown>> | undefined => {
      if (Array.isArray(node)) return node.map(find).find(Boolean);
      if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
      if (node.type === "button" && node.props.children === label) return node;
      return find(node.props.children as React.ReactNode);
    };
    return find(render())!;
  };
  try {
    render(); await tick();
    (button("No").props.onClick as () => void)(); await tick();
    expect(renderToStaticMarkup(render())).toContain("Builder’s statement: No.");
    for (const label of ["Attach generated practice image", "Check file integrity", "Complete this stage"]) {
      expect(button(label).props.disabled).toBe(false);
      (button(label).props.onClick as () => void)(); await tick();
    }
    expect(renderToStaticMarkup(render())).toContain('data-testid="stage-status">Complete<');
    const posts = fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([path, init]) => [path, JSON.parse(init!.body!).action]);
    expect(posts).toEqual([
      [`/api/jobs/${jobId}/close-out/account`, "answer_statement"],
      [`/api/jobs/${jobId}/proof`, "select_generated"],
      [`/api/jobs/${jobId}/proof`, "finalize"],
      [`/api/jobs/${jobId}/proof`, "complete"],
    ]);
  } finally { proofRoute.v2 = false; proofHooks.active = false; proofHooks.reset(); }
});

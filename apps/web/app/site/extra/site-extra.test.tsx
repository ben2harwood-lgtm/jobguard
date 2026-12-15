import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { SiteExtra } from "./site-extra";
import { LocalDictation } from "../../ui/local-dictation";

// Hook harness follows job-sources.test.tsx; effects and fetches run without a browser.
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: { value?: unknown; current?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | undefined }[] = [];
  const effects: (() => void)[] = [];
  return {
    reset() { cursor = 0; slots.length = 0; effects.length = 0; },
    render() { cursor = 0; },
    effects() { while (effects.length) effects.shift()!(); },
    useState(initial: unknown) {
      const index = cursor++;
      slots[index] ??= { value: initial };
      return [slots[index]!.value, (value: unknown) => { slots[index]!.value = value; }];
    },
    useRef(initial: unknown) { return slots[cursor++] ??= { current: initial }; },
    useCallback(fn: unknown, deps: readonly unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old?.deps || !deps.every((v, i) => Object.is(v, old.deps![i]))) slots[index] = { value: fn, deps };
      return slots[index]!.value;
    },
    useEffect(fn: () => (() => void) | void, deps: readonly unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old?.deps || !deps.every((v, i) => Object.is(v, old.deps![i]))) {
        slots[index] = { deps };
        effects.push(() => { old?.cleanup?.(); slots[index]!.cleanup = fn() || undefined; });
      }
    },
  };
});
vi.mock("react", async original => ({ ...await original<typeof React>(), ...hooks }));
vi.mock("next/link", () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock("../../northside/northside-practice", () => ({ NorthsidePractice: () => null }));
vi.mock("./site-visit", () => ({ SiteVisit: () => null }));
vi.mock("../../ui/local-dictation", () => ({ LocalDictation: () => null }));
afterEach(() => { hooks.reset(); vi.unstubAllGlobals(); });

const jobId = "11111111-1111-4111-8111-111111111111", extraId = "22222222-2222-4222-8222-222222222222";
async function screen(role: string, historyAvailable = true) {
  vi.stubGlobal("React", React);
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    let body: unknown;
    if (url === "/api/contractor/site/jobs") body = { jobs: [{ jobId, reference: "Fictional order", openVisitId: null }] };
    else if (url === "/api/northside/extras") body = { role, extras: [{ jobId, extraId, orderReference: "Fictional order", description: "Fictional extra", state: "awaiting_approval", quotedPence: null, outcome: null, hasPhoto: false, residentConfirmed: false }] };
    else if (url.endsWith("/supervisor-queries")) body = { version: "site-supervisor-queries.v1", jobId, queries: [] };
    else if (url === "/api/northside/photo") body = { photoEvidenceId: extraId, photoSha256: "a".repeat(64) };
    else if (url.endsWith("/site-extras")) body = { version: "site-extra-logged.v4", environment: "synthetic_demo", realExternalActions: 0, jobId, extraId, state: "logged", evidence: { photoEvidenceId: extraId, residentConfirmationEvidenceId: extraId, contentFormat: "site-extra-content.v1", contentSha256: "b".repeat(64) } };
    else if (url.endsWith("/proceed")) {
      if (role === "surveyor" || !historyAvailable) return { ok: false, status: 404, json: async () => ({ code: "NOT_FOUND" }) };
      body = { version: "extra-proceed-view.v1", jobId, extraId, requestId: extraId, history: [{ statementId: extraId, commandId: extraId, requestId: extraId, revisionHash: "a".repeat(64), actorMembershipId: jobId, recordedAt: "2026-11-05T12:00:00Z", reason: "Fictional urgent work" }] };
    } else throw new Error(`Unexpected fetch: ${url}`);
    return { ok: true, status: 200, json: async () => body };
  });
  vi.stubGlobal("fetch", fetcher);
  let html = "";
  for (let i = 0; i < 4; i++) {
    hooks.render(); html = renderToStaticMarkup(SiteExtra()); hooks.effects();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  const render = () => { hooks.render(); return SiteExtra(); };
  return { html, render, fetcher, proceedCalls: fetcher.mock.calls.filter(([url]) => url.endsWith("/proceed")) };
}

type Node = React.ReactElement<Record<string, any>>;
function all(tree: React.ReactNode, match: (node: Node) => boolean): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(child => all(child, match));
  if (!React.isValidElement<Record<string, any>>(tree)) return [];
  return [...(match(tree) ? [tree] : []), ...all(tree.props.children, match)];
}

it("names Log extra in the dictation notice and submits only the checked description", async () => {
  const { render, fetcher } = await screen("operative");
  const find = (match: (node: Node) => boolean) => all(render(), match)[0]!;
  const button = (label: string) => find(node => node.type === "button" && node.props.children === label);
  const dictation = find(node => node.type === LocalDictation);
  const checked = "Fictional checked extra work", discarded = "Discarded fictional raw transcript";
  const callsBeforeDictation = fetcher.mock.calls.length;
  dictation.props.onUse(checked, discarded);
  expect(fetcher).toHaveBeenCalledTimes(callsBeforeDictation);
  expect(find(node => node.props.id === "description").props.value).toBe(checked);
  find(node => node.props.id === "note").props.onChange({ target: { value: "Fictional office note" } });
  button("Not started").props.onClick();
  expect(button("Attach practice photo").props.disabled).toBe(false);
  button("Attach practice photo").props.onClick();
  await new Promise<void>(resolve => setImmediate(resolve));
  const photoRequest = fetcher.mock.calls.find(([url]) => url === "/api/northside/photo")!;
  expect(JSON.parse(photoRequest[1]!.body as string).description).toBe("Generated practice photo");
  find(node => node.type === "input" && node.props.type === "checkbox").props.onChange({ target: { checked: true } });
  const submit = button("Log extra");
  expect(dictation.props.submitLabel).toBe(submit.props.children);
  expect(submit.props.disabled).toBe(false);
  submit.props.onClick();
  await new Promise<void>(resolve => setImmediate(resolve));
  const logRequest = fetcher.mock.calls.find(([url]) => url.endsWith("/site-extras"))!;
  expect(JSON.parse(logRequest[1]!.body as string)).toEqual({
    version: "log-site-extra.v4", commandId: expect.any(String), workStatus: "not_started",
    description: checked, note: "Fictional office note", photoEvidenceId: extraId,
    residentConfirmation: { shownContentSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
  });
  expect(JSON.stringify(fetcher.mock.calls)).not.toContain(discarded);
  expect(renderToStaticMarkup(render())).toContain("Extra logged. It is waiting for a price and approval.");

  // Render the real notice with the caller's props, isolated from the form's hook state.
  const actual = await vi.importActual<typeof import("../../ui/local-dictation")>("../../ui/local-dictation");
  hooks.reset();
  const notice = renderToStaticMarkup(actual.LocalDictation(dictation.props as React.ComponentProps<typeof LocalDictation>));
  expect(notice).toContain("Your voice is turned into words on this device and no audio leaves it. The words you check are sent to Complete Works when you press Log extra.");
  expect(notice).not.toContain("Make my draft");
});

it("a surveyor's My extras list never requests or alerts about forbidden proceed history", async () => {
  const { html, proceedCalls } = await screen("surveyor");
  expect(html).toContain('aria-label="My extras"');
  expect(html).toContain("Fictional extra");
  expect(html).not.toContain("Proceed history unavailable.");
  expect(html).not.toContain('aria-label="Extra proceed history"');
  expect(proceedCalls).toHaveLength(0);
});
it.each(["operative", "supervisor"])("a %s still sees proceed history", async role => {
  const { html, proceedCalls } = await screen(role);
  expect(proceedCalls).toHaveLength(1);
  expect(html).toContain('aria-label="Extra proceed history"');
  expect(html).toContain("Fictional urgent work");
  expect(html).not.toContain("Proceed history unavailable.");
  expect(html.includes("Record proceed statement")).toBe(role === "operative");
});
it("an operative still sees an alert when permitted proceed history cannot load", async () => {
  const { html, proceedCalls } = await screen("operative", false);
  expect(proceedCalls).toHaveLength(1);
  expect(html).toContain('role="alert"');
  expect(html).toContain("Proceed history unavailable.");
});

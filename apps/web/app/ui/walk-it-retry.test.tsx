import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WalkIt } from "./jobguard-app";
import { StateScreen } from "../(designed)/designed-ui";
import { cancelLocalSpeech, createLocalSpeechAdapter } from "./local-speech";
import { dictationMessage, LocalDictation, speechFailure, type LocalAvailability, type LocalSpeechAdapter } from "./local-dictation";

// Exercise the real component's handlers using the established review-proposal harness.
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const frames = new Map<string, any[]>();
  let slots: any[] = [];
  const cleanups: (() => void)[] = [];
  return {
    reset() { cursor = 0; frames.clear(); slots = []; },
    render(component = "walk") { cursor = 0; if (!frames.has(component)) frames.set(component, []); slots = frames.get(component)!; },
    cleanup() { for (const cleanup of cleanups.splice(0)) cleanup(); },
    useState(initial: any) {
      const index = cursor++;
      const frame = slots;
      if (!(index in frame)) frame[index] = typeof initial === "function" ? initial() : initial;
      return [frame[index], (value: any) => { frame[index] = typeof value === "function" ? value(frame[index]) : value; }];
    },
    useRef(initial: unknown) { return slots[cursor++] ??= { current: initial }; },
    useEffect(effect: () => void | (() => void), dependencies: unknown[]) {
      const index = cursor++, previous = slots[index] as unknown[] | undefined;
      if (previous && previous.length === dependencies.length && previous.every((value, i) => Object.is(value, dependencies[i]))) return;
      slots[index] = dependencies;
      const cleanup = effect();
      if (cleanup) cleanups.push(cleanup);
    },
  };
});
vi.mock("react", async original => ({ ...await original<typeof React>(), ...hooks }));
type Node = React.ReactElement<Record<string, any>>;
function all(tree: React.ReactNode, match: (node: Node) => boolean): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(child => all(child, match));
  if (!React.isValidElement<Record<string, any>>(tree)) return [];
  return [...(match(tree) ? [tree] : []), ...all(tree.props.children, match)];
}
function text(tree: React.ReactNode): string {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (React.isValidElement<Record<string, any>>(tree)) return text(tree.props.children);
  return typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
}
const firstSource = "Fictional room. Protect room £200.00.";
const editedSource = "Fictional room. Protect room £250.00.";
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
type CaptureBody = { captureId: string; source: { kind: string; text: string; acquisition?: unknown }; [key: string]: unknown };

function captureServer() {
  let session = 0;
  const saved = new Map<string, { session: number; snapshot: string; result: Record<string, unknown> }>();
  const requests: CaptureBody[] = [];
  const replaceSession = () => { session++; };
  const fetcher = vi.fn(async (url: unknown, init: RequestInit) => {
    if (url === "/api/session" && init.method === "POST") {
      replaceSession();
      return Response.json({}); // The practice credential is an HttpOnly cookie, never response data.
    }
    const body = JSON.parse(init.body as string) as CaptureBody;
    requests.push(body);
    const { captureId, ...input } = body;
    const snapshot = JSON.stringify(input);
    const existing = saved.get(captureId);
    if (existing && existing.session !== session) return Response.json({ code: "NOT_FOUND" }, { status: 404 });
    if (existing && existing.snapshot !== snapshot) return new Response(JSON.stringify({ code: "CAPTURE_ID_REUSED" }), { status: 409 });
    const result = existing?.result ?? {
      jobId: `job-${saved.size + 1}`,
      source: body.source,
      proposal: { lines: [{ description: { value: body.source.text }, unitPricePence: { value: 20000 } }], questions: [] },
    };
    saved.set(captureId, { session, snapshot, result });
    return new Response(JSON.stringify(result), { status: 201 });
  });
  vi.stubGlobal("fetch", fetcher);
  return { saved, requests, fetcher, replaceSession };
}
function loseNextResponse(server: ReturnType<typeof captureServer>) {
  const persist = server.fetcher.getMockImplementation()!;
  server.fetcher.mockImplementationOnce(async (...args) => { await persist(...args); throw new Error("Connection lost after save"); });
}
function panel(tenantId = "tenant") {
  const captured = vi.fn();
  const render = () => { hooks.render(); return WalkIt({ tenantId, initialText: firstSource, close: vi.fn(), onCaptured: captured }); };
  const source = (tree: React.ReactNode) => all(tree, node => node.type === "textarea")[0]!;
  const button = (tree: React.ReactNode) => all(tree, node => node.type === "button" && text(node.props.children) === "Make my draft")[0]!;
  const edit = (value: string) => source(render()).props.onChange({ target: { value } });
  const submit = async () => { button(render()).props.onClick(); await vi.waitFor(() => expect(button(render()).props.disabled).toBe(false)); };
  return { render, source, button, edit, submit, captured };
}
beforeEach(() => {
  hooks.reset(); vi.stubGlobal("React", React);
  const stored = new Map<string, string>();
  vi.stubGlobal("sessionStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key), clear: () => stored.clear() });
});
afterEach(() => { hooks.cleanup(); vi.unstubAllGlobals(); });

it("names the capture submit button in its dictation privacy notice", () => {
  const p = panel();
  const node = all(p.render(), element => element.type === LocalDictation)[0]!;
  expect(node.props.submitLabel).toBe(text(p.button(p.render()).props.children));
  hooks.render("dictation");
  expect(text(LocalDictation(node.props as React.ComponentProps<typeof LocalDictation>))).toContain("Your voice is turned into words on this device and no audio leaves it. The words you check are sent to Complete Works when you press Make my draft.");
});

it("makes a new draft for edited source and reuses each saved draft when returning to its exact source", async () => {
  const server = captureServer(), p = panel();
  await p.submit();
  expect(text(p.render())).toContain("Your draft is ready");
  p.edit(editedSource);
  expect(text(p.render())).not.toContain("Check and edit my draft");
  expect(text(p.render())).toContain("Previously saved drafts stay in Jobs");
  await p.submit();
  expect(text(p.render())).toContain("Your draft is ready");
  expect(p.captured).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: "job-2", source: expect.objectContaining({ text: editedSource }) }));
  expect(server.requests[1]!.captureId).not.toBe(server.requests[0]!.captureId);
  await p.submit();
  expect(server.requests[2]).toEqual(server.requests[1]);
  expect(p.captured).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: "job-2" }));
  p.edit(firstSource);
  await p.submit();
  expect(server.requests[3]).toEqual(server.requests[0]);
  expect(p.captured).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: "job-1" }));
  expect(new Set(server.requests.map(request => request.captureId)).size).toBe(2);
  expect(server.saved.size).toBe(2);
  expect(server.saved.get(server.requests[0]!.captureId)!.result.source).toMatchObject({ text: firstSource });
});

it.each(["remount", "reload"])("confirmed saves reuse the same capture and job on the open screen, but a %s starts fresh", async lifecycle => {
  const server = captureServer(), p = panel();
  await p.submit();
  await p.submit();
  expect(server.requests).toHaveLength(2);
  expect(server.requests[1]).toEqual(server.requests[0]);
  expect(p.captured).toHaveBeenNthCalledWith(1, expect.objectContaining({ jobId: "job-1" }));
  expect(p.captured).toHaveBeenNthCalledWith(2, expect.objectContaining({ jobId: "job-1" }));
  expect(server.saved.size).toBe(1);
  hooks.reset(); // A new panel and a reload both start with an empty in-memory ref.
  if (lifecycle === "reload") sessionStorage.clear();
  const fresh = panel(); await fresh.submit();
  expect(server.requests).toHaveLength(3);
  expect(server.requests[2]!.captureId).not.toBe(server.requests[0]!.captureId);
  expect(server.requests[2]!.source).toEqual(server.requests[0]!.source);
  expect(fresh.captured).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: "job-2" }));
  expect(server.saved.size).toBe(2);
});

it.each(["non-JSON", "5xx"])("keeps the retry identity after a %s response", async failure => {
  const server = captureServer(), p = panel();
  const persist = server.fetcher.getMockImplementation()!;
  server.fetcher.mockImplementationOnce(async (...args) => {
    await persist(...args);
    return failure === "non-JSON" ? new Response("interrupted") : Response.json({ code: "UNAVAILABLE" }, { status: 503 });
  });
  await p.submit();
  expect(p.captured).not.toHaveBeenCalled();
  await p.submit();
  expect(server.requests).toHaveLength(2);
  expect(server.requests[1]).toEqual(server.requests[0]);
  expect(server.saved.size).toBe(1);
});

it("reuses the full request after a lost response without making another saved draft", async () => {
  const server = captureServer(), p = panel();
  const persist = server.fetcher.getMockImplementation()!;
  server.fetcher.mockImplementationOnce(async (...args) => { await persist(...args); throw new Error("Connection lost after save"); });
  await p.submit();
  expect(text(p.render())).toContain("Your original text is still here");
  expect(p.source(p.render()).props.value).toBe(firstSource);
  await p.submit();
  expect(server.requests[1]).toEqual(server.requests[0]);
  expect(server.saved.size).toBe(1);
  expect(p.captured).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: "job-1" }));
});

it("RV4-01: reload after a lost capture response retries the original identity and recovers one job", async () => {
  const server = captureServer(), p = panel();
  const persist = server.fetcher.getMockImplementation()!;
  server.fetcher.mockImplementationOnce(async (...args) => { await persist(...args); throw new Error("Connection lost after save"); });
  await p.submit();
  expect(server.saved.size).toBe(1);
  hooks.reset(); // Reload loses all React state, while browser session storage survives.
  const reloaded = panel();
  await reloaded.submit();
  expect(server.requests[1]).toEqual(server.requests[0]);
  expect(server.saved.size).toBe(1);
  expect(reloaded.captured).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: "job-1" }));
});

it("a new example practice session captures the same words with a new identity in the same tab", async () => {
  const server = captureServer(), p = panel();
  loseNextResponse(server);
  await p.submit();
  hooks.render("session-start");
  const retry = vi.fn();
  const screen = StateScreen({ load: { state: "signed-out" }, retry, title: "Today" });
  all(screen, node => node.type === "button" && text(node.props.children) === "Look around an example firm")[0]!.props.onClick();
  await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce());
  // Even a still-mounted capture form must not retain the earlier session's ID.
  loseNextResponse(server);
  await p.submit();
  expect(server.requests).toHaveLength(2);
  expect(server.requests[1]!.captureId).not.toBe(server.requests[0]!.captureId);
  expect(server.requests[1]!.source).toEqual(server.requests[0]!.source);
  expect(p.captured).not.toHaveBeenCalled();
  hooks.reset();
  const reloaded = panel(); await reloaded.submit();
  expect(server.requests[2]).toEqual(server.requests[1]);
  expect(reloaded.captured).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: "job-2" }));
  expect(server.saved.size).toBe(2);
});

it("NOT_FOUND on a stored capture drops that identity and retries once with a fresh reload-safe ID", async () => {
  const server = captureServer();
  loseNextResponse(server);
  await panel().submit();
  // Credential replacement outside this screen: the old persisted ID is now unavailable.
  server.replaceSession(); hooks.reset();
  const reloaded = panel(); await reloaded.submit();
  expect(server.requests).toHaveLength(3);
  expect(server.requests[1]).toEqual(server.requests[0]);
  expect(server.requests[2]!.captureId).not.toBe(server.requests[0]!.captureId);
  expect(reloaded.captured).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: "job-2" }));
  hooks.reset(); await panel().submit();
  expect(server.requests[3]!.captureId).not.toBe(server.requests[2]!.captureId);
  expect(server.saved.size).toBe(3);
});

it("does not loop when NOT_FOUND also rejects the one fresh retry", async () => {
  const server = captureServer();
  loseNextResponse(server);
  await panel().submit(); hooks.reset();
  const requests: CaptureBody[] = [];
  server.fetcher.mockImplementation(async (_url, init) => {
    requests.push(JSON.parse(init.body as string) as CaptureBody);
    return Response.json({ code: "NOT_FOUND" }, { status: 404 });
  });
  const p = panel(); await p.submit();
  expect(requests).toHaveLength(2);
  expect(requests[0]).toEqual(server.requests[0]);
  expect(requests[1]!.captureId).not.toBe(requests[0]!.captureId);
  expect(p.captured).not.toHaveBeenCalled();
  expect(p.source(p.render()).props.value).toBe(firstSource);
  // CW-35: the refusal is said in plain words; the server code is never shown.
  expect(text(p.render())).toContain("We could not make the draft. Your original text is still here; change it or try again.");
  expect(text(p.render())).not.toContain("NOT_FOUND");
});

it("does not retry NOT_FOUND for a newly minted capture ID", async () => {
  const server = captureServer();
  server.fetcher.mockImplementation(async () => Response.json({ code: "NOT_FOUND" }, { status: 404 }));
  const p = panel(); await p.submit();
  expect(server.fetcher).toHaveBeenCalledOnce();
  expect(p.captured).not.toHaveBeenCalled();
  expect(p.source(p.render()).props.value).toBe(firstSource);
});

it("a refused example session start preserves the current session's retry identity", async () => {
  const server = captureServer(), p = panel();
  loseNextResponse(server);
  await p.submit();
  server.fetcher.mockResolvedValueOnce(Response.json({ code: "UNAVAILABLE" }, { status: 503 }));
  hooks.render("session-start");
  const retry = vi.fn();
  const screen = StateScreen({ load: { state: "signed-out" }, retry, title: "Today" });
  all(screen, node => node.type === "button" && text(node.props.children) === "Look around an example firm")[0]!.props.onClick();
  await vi.waitFor(() => expect(server.fetcher).toHaveBeenCalledTimes(2));
  await flush();
  expect(retry).not.toHaveBeenCalled();
  await p.submit();
  expect(server.requests[1]).toEqual(server.requests[0]);
  expect(server.saved.size).toBe(1);
});

it("keeps persisted capture identities separate for another business and edited source after reload", async () => {
  const server = captureServer();
  loseNextResponse(server);
  await panel().submit();
  hooks.reset();
  const edited = panel(); edited.edit(editedSource); await edited.submit();
  hooks.reset(); await panel("another-tenant").submit();
  expect(new Set(server.requests.map(request => request.captureId)).size).toBe(3);
  hooks.reset(); await panel().submit();
  expect(server.requests[3]).toEqual(server.requests[0]);
  expect(server.saved.size).toBe(3);
});

it("does not send a capture until its retry identity can survive reload", async () => {
  const server = captureServer();
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => { throw new Error("Storage unavailable"); } });
  const p = panel(); await p.submit();
  expect(server.fetcher).not.toHaveBeenCalled();
  expect(p.source(p.render()).props.value).toBe(firstSource);
  expect(text(p.render())).toContain("Your original text is still here");
  expect(p.button(p.render()).props.disabled).toBe(false);
});

it("suppresses same-tick double clicks while the first draft request is pending", async () => {
  const server = captureServer(), p = panel();
  const persist = server.fetcher.getMockImplementation()!;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  server.fetcher.mockImplementationOnce(async (...args) => { await pending; return persist(...args); });
  const button = p.button(p.render());
  button.props.onClick(); button.props.onClick();
  expect(p.button(p.render()).props.disabled).toBe(true);
  await vi.waitFor(() => expect(server.fetcher).toHaveBeenCalledTimes(1));
  expect(server.fetcher).toHaveBeenCalledTimes(1);
  expect(p.button(p.render()).props.disabled).toBe(true);
  expect(p.source(p.render()).props.disabled).toBe(true);
  p.edit(editedSource);
  all(p.render(), node => node.type === LocalDictation)[0]!.props.onUse(editedSource, editedSource);
  expect(p.source(p.render()).props.value).toBe(firstSource);
  release(); await flush();
  expect(server.saved.size).toBe(1);
  expect(p.button(p.render()).props.disabled).toBe(false);
});

it("includes dictation provenance in capture identity even when the edited text is unchanged", async () => {
  const server = captureServer(), p = panel();
  loseNextResponse(server);
  await p.submit();
  all(p.render(), node => node.type === LocalDictation)[0]!.props.onUse(firstSource, firstSource);
  loseNextResponse(server);
  await p.submit();
  all(p.render(), node => node.type === LocalDictation)[0]!.props.onUse(firstSource, "Original local transcript");
  await p.submit();
  expect(server.requests).toHaveLength(3);
  expect(p.captured).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jobId: "job-3" }));
  expect(server.saved.size).toBe(3);
  expect(new Set(server.requests.map(request => request.captureId)).size).toBe(3);
  expect(server.requests[1]!.source.acquisition).toMatchObject({ humanEdited: false });
  expect(server.requests[2]!.source.acquisition).toMatchObject({ humanEdited: true });
  for (const request of server.requests.slice(1)) expect(request.source.acquisition).not.toHaveProperty("rawFinalText");
  expect(JSON.stringify(server.requests)).not.toContain("Original local transcript");
});

it.each(["Stop listening", "Cancel dictation"])("keeps %s usable during a pending capture without applying different source", async control => {
  const server = captureServer(), p = panel();
  const persist = server.fetcher.getMockImplementation()!;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  server.fetcher.mockImplementationOnce(async (...args) => { await pending; return persist(...args); });
  let callbacks!: Parameters<LocalSpeechAdapter["start"]>[0];
  const stop = vi.fn(() => callbacks.end()), cancel = vi.fn();
  const adapter: LocalSpeechAdapter = {
    configuration: { language: "en-GB", processLocally: true, remoteFallback: false },
    available: async () => "installed", install: async () => true,
    start: vi.fn(next => { callbacks = next; return { stop, cancel }; }),
  };
  vi.stubGlobal("window", { __JOBGUARD_SPEECH_ADAPTER__: adapter });
  const dictation = () => {
    const node = all(p.render(), element => element.type === LocalDictation)[0]!;
    hooks.render("dictation");
    return LocalDictation(node.props as React.ComponentProps<typeof LocalDictation>);
  };
  const speechButton = (label: string) => all(dictation(), node => node.type === "button" && text(node.props.children) === label)[0]!;
  dictation(); await flush();
  speechButton("Talk through a quote").props.onClick(); await flush();
  callbacks.final(editedSource, "fictional-speech-1");
  expect(adapter.start).toHaveBeenCalledTimes(1);
  p.button(p.render()).props.onClick();
  await vi.waitFor(() => expect(server.fetcher).toHaveBeenCalledTimes(1));
  expect(server.fetcher).toHaveBeenCalledTimes(1);
  expect(p.source(p.render()).props.disabled).toBe(true);
  // Native fieldset disabling overrides each child's own disabled prop.
  const blockingAncestors = all(p.render(), node => node.type === "fieldset" && node.props.disabled && all(node.props.children, child => child.type === LocalDictation).length > 0);
  expect(blockingAncestors).toHaveLength(0);
  expect(speechButton("Use these words").props.disabled).toBe(true);
  speechButton("Use these words").props.onClick();
  expect(cancel).not.toHaveBeenCalled();
  expect(p.source(p.render()).props.value).toBe(firstSource);
  expect(speechButton(control).props.disabled).not.toBe(true);
  speechButton(control).props.onClick();
  expect(control === "Stop listening" ? stop : cancel).toHaveBeenCalledTimes(1);
  expect(speechButton("Talk through a quote").props.disabled).toBe(true);
  speechButton("Talk through a quote").props.onClick();
  expect(adapter.start).toHaveBeenCalledTimes(1);
  release(); await flush();
  expect(server.saved.size).toBe(1);
  expect(server.requests[0]!.source).toMatchObject({ kind: "text", text: firstSource });
  expect(speechButton("Talk through a quote").props.disabled).toBe(false);
  if (control === "Stop listening") {
    expect(speechButton("Use these words").props.disabled).toBe(false);
    speechButton("Use these words").props.onClick();
    expect(p.source(p.render()).props.value).toBe(editedSource);
    await p.submit();
    expect(server.requests[1]!.captureId).not.toBe(server.requests[0]!.captureId);
    expect(server.requests[1]!.source).toMatchObject({ kind: "browser_local_transcript", text: editedSource });
  }
});

it("does not install a speech model while a capture is pending", async () => {
  captureServer();
  const install = vi.fn(async () => true);
  const adapter: LocalSpeechAdapter = {
    configuration: { language: "en-GB", processLocally: true, remoteFallback: false },
    available: async () => "downloadable", install,
    start: vi.fn(() => ({ stop: vi.fn(), cancel: vi.fn() })),
  };
  vi.stubGlobal("window", { __JOBGUARD_SPEECH_ADAPTER__: adapter });
  const p = panel();
  let release!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { release = resolve; })));
  const dictation = () => {
    const node = all(p.render(), element => element.type === LocalDictation)[0]!;
    hooks.render("dictation");
    return LocalDictation(node.props as React.ComponentProps<typeof LocalDictation>);
  };
  dictation(); await flush();
  p.button(p.render()).props.onClick();
  const button = all(dictation(), node => node.type === "button" && text(node.props.children) === "Talk through a quote")[0]!;
  expect(button.props.disabled).toBe(true);
  button.props.onClick(); await flush();
  expect(install).not.toHaveBeenCalled();
  // The capture is sent only after its words are hashed on another thread, which one tick doesn't cover on a busy machine.
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  release(new Response(JSON.stringify({ code: "DATABASE_UNAVAILABLE" }), { status: 503 })); await flush();
  const enabled = all(dictation(), node => node.type === "button" && text(node.props.children) === "Talk through a quote")[0]!;
  expect(enabled.props.disabled).toBe(false);
});

it("keeps source and gives a recovery step for a typed conflict instead of inviting the same conflicting retry", async () => {
  captureServer();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: "CAPTURE_ID_REUSED" }), { status: 409 })));
  const p = panel();
  await p.submit();
  expect(p.source(p.render()).props.value).toBe(firstSource);
  expect(text(p.render())).toContain("Copy your text before returning to Jobs");
  expect(text(p.render())).not.toContain("DATABASE_UNAVAILABLE");
  expect(text(p.render())).not.toContain("change it or try again");
  expect(p.button(p.render()).props.disabled).toBe(false);
});

// V2-SQ1: "Talk through a quote" asks for the microphone, loads the model and listens in one press.
function soloDictation(adapter: LocalSpeechAdapter | null, props: Partial<React.ComponentProps<typeof LocalDictation>> = {}) {
  if (adapter) vi.stubGlobal("window", { __JOBGUARD_SPEECH_ADAPTER__: adapter });
  const render = () => { hooks.render("solo"); return LocalDictation({ onUse: () => {}, submitLabel: "Make my draft", ...props }); };
  const button = (label = props.startLabel ?? "Talk through a quote") => all(render(), node => node.type === "button" && text(node.props.children) === label)[0];
  return { render, button };
}
function fakeAdapter(availability: LocalAvailability, install: LocalSpeechAdapter["install"] = async () => true) {
  return {
    configuration: { language: "en-GB", processLocally: true, remoteFallback: false },
    available: async () => availability, install: vi.fn(install),
    start: vi.fn(() => ({ stop: vi.fn(), cancel: vi.fn() })),
  } satisfies LocalSpeechAdapter;
}

it.each(["interim", "final"] as const)("RV4-04: cancelling a second dictation with a %s segment keeps the completed transcript and its raw provenance", async segment => {
  let callbacks!: Parameters<LocalSpeechAdapter["start"]>[0];
  const cancel = vi.fn(), onUse = vi.fn();
  const adapter: LocalSpeechAdapter = {
    ...fakeAdapter("installed"),
    start: vi.fn(next => { callbacks = next; return { stop: () => callbacks.end(), cancel }; }),
  };
  const solo = soloDictation(adapter, { onUse });
  solo.render(); await flush();
  solo.button()!.props.onClick(); await flush();
  callbacks.final("Paint walls", "first"); callbacks.end();
  solo.button()!.props.onClick(); await flush();
  if (segment === "final") callbacks.final("and fit shelves", "second");
  else callbacks.interim("and fit shelves");
  const recording = solo.render();
  if (segment === "final") expect(all(recording, node => node.type === "textarea")[0]?.props.value).toBe("Paint walls and fit shelves");
  else expect(text(recording)).toContain("and fit shelves");
  solo.button("Cancel dictation")!.props.onClick();
  expect(cancel).toHaveBeenCalledTimes(1);
  const tree = solo.render();
  expect(text(tree)).not.toContain("and fit shelves");
  expect(all(tree, node => node.type === "textarea")[0]?.props.value).toBe("Paint walls");
  solo.button("Use these words")!.props.onClick();
  expect(onUse).toHaveBeenCalledExactlyOnceWith("Paint walls", "Paint walls");
});

it("gives each microphone failure its own message, and says how to allow a refused one", () => {
  expect(dictationMessage("denied")).toBe("Complete Works can't use your microphone. To allow it, open this site's settings from the address bar, allow Microphone, then press Talk through a quote again. You can type the job below instead.");
  expect(dictationMessage("no_microphone")).toBe("No microphone found. You can type the job below instead.");
  expect(dictationMessage("no_speech")).toBe("We didn't hear anything. Press Talk through a quote to try again, or type below.");
  expect(dictationMessage("unsupported")).toBe("Voice doesn't work in this browser. Type the job below. It works the same way.");
  expect(dictationMessage("failed")).toBe("The microphone stopped. Your words so far are kept. You can try again or type.");
  for (const [name, code] of [["NotAllowedError", "denied"], ["SecurityError", "denied"], ["NotFoundError", "no_microphone"],
    ["OverconstrainedError", "no_microphone"], ["AbortError", "failed"]] as const) expect(speechFailure(new DOMException("x", name))).toBe(code);
  expect(speechFailure(new Error("worker"))).toBe("failed");
});

it.each(["downloadable", "installed"] as const)("one press starts listening when the voice model is %s", async availability => {
  const adapter = fakeAdapter(availability), solo = soloDictation(adapter);
  solo.render(); await flush();
  expect(text(solo.render())).toContain("Your voice is turned into words on this device and no audio leaves it. The words you check are sent to Complete Works when you press Make my draft.");
  expect(solo.button()!.props.disabled).toBe(false);
  solo.button()!.props.onClick(); await flush();
  expect(adapter.install).toHaveBeenCalledTimes(availability === "downloadable" ? 1 : 0);
  expect(adapter.start).toHaveBeenCalledTimes(1);
  expect(text(solo.render())).toContain("Listening on this device");
  expect(solo.button()!.props.disabled).toBe(true);
  expect(all(solo.render(), node => node.type === "button" && text(node.props.children) === "Install on-device voice")).toEqual([]);
});

it("is disabled while a draft is saving, and an unsupported browser says to type instead", async () => {
  const pending = soloDictation(fakeAdapter("downloadable"), { applyDisabled: true });
  pending.render(); await flush();
  expect(pending.button()!.props.disabled).toBe(true);
  hooks.reset();
  const unsupported = soloDictation(fakeAdapter("unavailable"));
  unsupported.render(); await flush();
  expect(unsupported.button()!.props.disabled).toBe(true);
  expect(text(unsupported.render())).toContain(dictationMessage("unsupported"));
});

it.each([["NotAllowedError", "denied"], ["NotFoundError", "no_microphone"]] as const)("a microphone %s gives the %s message and can be pressed again", async (name, code) => {
  const adapter = fakeAdapter("downloadable", async () => { throw new DOMException("refused", name); }), solo = soloDictation(adapter);
  solo.render(); await flush();
  solo.button()!.props.onClick(); await flush();
  expect(adapter.start).not.toHaveBeenCalled();
  expect(text(solo.render())).toContain(dictationMessage(code));
  expect(solo.button()!.props.disabled).toBe(false);
  solo.button()!.props.onClick(); await flush();
  expect(adapter.install).toHaveBeenCalledTimes(2);
});

it("keeps the extra-work screen's own button label and uses it in its messages", async () => {
  const solo = soloDictation(fakeAdapter("downloadable", async () => { throw new DOMException("refused", "NotAllowedError"); }), { startLabel: "Talk through the example" });
  solo.render(); await flush();
  expect(solo.button("Talk through a quote")).toBeUndefined();
  solo.button()!.props.onClick(); await flush();
  expect(text(solo.render())).toContain("then press Talk through the example again");
});

// Codex review on #1002: Cancel while the voice model loads must settle the install, or every later press is ignored.
it("cancelling while the on-device model loads settles the install so it can be tried again", async () => {
  const track = { stop: vi.fn() };
  class SilentWorker { onmessage: unknown; onerror: unknown; onmessageerror: unknown; postMessage() {} terminate = vi.fn(); }
  class Context { sampleRate = 16000; resume() { return Promise.resolve(); } close() { return Promise.resolve(); } }
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } });
  vi.stubGlobal("window", { AudioContext: Context });
  vi.stubGlobal("AudioContext", Context);
  vi.stubGlobal("Worker", SilentWorker);
  try {
    const adapter = createLocalSpeechAdapter(() => {})!;
    const install = adapter.install();
    await new Promise(resolve => setTimeout(resolve, 0)); // the microphone is granted and the model is loading
    cancelLocalSpeech(adapter);
    await expect(install).rejects.toThrow("Local speech cancelled");
    expect(track.stop).toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it("words from the hosted speech service are sent as checked text, never recorded as on-device dictation", async () => {
  const server = captureServer(), p = panel();
  all(p.render(), node => node.type === LocalDictation)[0]!.props.onUse(firstSource, "Hosted words", "hosted");
  await p.submit();
  expect(server.requests[0]!.source).toEqual({ kind: "text", text: firstSource });
  expect(JSON.stringify(server.requests)).not.toContain("processLocally");
  all(p.render(), node => node.type === LocalDictation)[0]!.props.onUse(editedSource, editedSource, "local");
  await p.submit();
  expect(server.requests.at(-1)!.source).toMatchObject({ kind: "browser_local_transcript", acquisition: { processLocally: true, audioUploaded: false } });
});

it("Q134: unsure figure spans from hosted words are sent with exactly those words, and not after an edit or for on-device words", async () => {
  const server = captureServer(), p = panel();
  const words = "Fit fifty sockets at £40 each.", spans = [{ start: 4, end: 9 }];
  const use = (...args: unknown[]) => (all(p.render(), node => node.type === LocalDictation)[0]!.props.onUse as (...a: unknown[]) => void)(...args);
  use(words, words, "hosted", spans);
  await p.submit();
  expect(server.requests.at(-1)!.source).toEqual({ kind: "text", text: words, unsureSpans: spans });
  p.edit("Fit fifteen sockets at £40 each.");
  await p.submit();
  expect(server.requests.at(-1)!.source).toEqual({ kind: "text", text: "Fit fifteen sockets at £40 each." });
  use(words, words, "hosted");
  await p.submit();
  expect(server.requests.at(-1)!.source).not.toHaveProperty("unsureSpans");
});

it("CW-19: quotes use the common capture control and focus the existing work details field",()=>{
 hooks.render("cw19-quote");
 const tree=WalkIt({tenantId:"tenant",close:()=>{},designed:true,mode:"own"});
 const voice=all(tree,n=>n.type===LocalDictation)[0]!;
 expect(voice.props.startLabel).toBeUndefined();
 expect(voice.props.typedInputId).toBe("walk-source");
 expect(all(tree,n=>n.type==="textarea"&&n.props.id===voice.props.typedInputId)).toHaveLength(1);
});

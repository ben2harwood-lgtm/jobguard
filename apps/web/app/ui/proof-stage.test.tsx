import { afterEach, expect, it, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { commandKey, newestOnly, PROOF_CHANGED, PROOF_NOT_STARTED_HEADER, ProofStage, proofUploadControls, wrongProofFile } from "./proof-stage";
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

it("H1: a refused or timed-out upload lets the builder attach a new image; an interrupted check can run again", () => {
  const upload = (state: string, replaceable?: boolean) => ({ id: "u", state, objectVersionId: "v", evidenceId: null, ...(replaceable === undefined ? {} : { replaceable }) });
  expect(proofUploadControls(null)).toEqual({ canAttach: true, canCheck: false, state: "Not attached" });
  expect(proofUploadControls(upload("pending"))).toMatchObject({ canAttach: false, canCheck: true, state: "Uploading" });
  // An interrupted verification leaves the upload quarantined: the check can be run again while it is in time.
  expect(proofUploadControls(upload("quarantined", false))).toMatchObject({ canAttach: false, canCheck: true });
  expect(proofUploadControls(upload("pending", true))).toEqual({ canAttach: true, canCheck: false, state: "This upload ran out of time. Attach a new image." });
  expect(proofUploadControls(upload("quarantined", true))).toMatchObject({ canAttach: true, canCheck: false });
  expect(proofUploadControls(upload("rejected", true))).toEqual({ canAttach: true, canCheck: false, state: "This file was refused. Attach a new image." });
  // Main's read sends no flag: its controls stay as they were.
  expect(proofUploadControls(upload("rejected"))).toMatchObject({ canAttach: false, canCheck: false });
  expect(proofUploadControls(upload("verified"))).toMatchObject({ canAttach: false, canCheck: false, state: "File integrity checked · synthetic example" });
});

// #1383 desktop Codex P2: a lost answer keeps the command id for that press, so pressing again replays it.
it("keys a command by its action and target, so a retry of the same press reuses its id", () => {
  const attach = { action: "select_generated", scopeItemId: "s", fixture: "completion-photo" };
  expect(commandKey(attach)).toBe(commandKey({ ...attach }));
  expect(commandKey(attach)).not.toBe(commandKey({ action: "finalize", uploadId: "u", objectVersionId: "v" }));
  expect(commandKey({ action: "finalize", uploadId: "u1" })).not.toBe(commandKey({ action: "finalize", uploadId: "u2" }));
});

// #1383 desktop Codex round 2 P2: an Attach that replaces an upload gets its own command, so a lost response that a read
// later confirmed never replays the expired upload's receipt; a retry with nothing attached still reuses its command.
it("keys a replacement Attach by the upload it replaces", () => {
  const attach = { action: "select_generated", scopeItemId: "s", fixture: "completion-photo" };
  expect(commandKey(attach, null)).toBe(commandKey(attach, undefined));
  expect(commandKey(attach, "expired-upload")).not.toBe(commandKey(attach, null));
  expect(commandKey({ action: "finalize", uploadId: "u" }, "x")).toBe(commandKey({ action: "finalize", uploadId: "u" }, "y"));
});

// #1383 desktop Codex round 2 P2: a slow recovery read that started before a successful retry is discarded.
it("lets only the newest read or answer set the panel", () => {
  const reads = newestOnly();
  const slowRecovery = reads.start();
  const retryAnswer = reads.start();
  expect(reads.isLatest(slowRecovery)).toBe(false);
  expect(reads.isLatest(retryAnswer)).toBe(true);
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

// #1383 desktop Codex P2/P3 (7707691418): failure sequences through the real handler.
function proofPanel(post: (body: Record<string, unknown>, view: Record<string, unknown>) => Promise<unknown>, read?: () => Promise<unknown>) {
  const jobId = "11111111-1111-4111-8111-111111111111", scopeItemId = "11111111-1111-4111-8111-111111111112";
  const view: Record<string, unknown> = { scopeItemId, mandatoryDecisionCount: 1, canChange: true, requiredEvidenceType: "electrical_certificate",
    realExternalActions: 0, statement: null, upload: null, completion: null };
  const fetch = vi.fn(async (_path: string, init?: { method?: string; body?: string }) => {
    if (init?.method !== "POST") return read ? read() : { ok: true, json: async () => structuredClone(view) };
    return post(JSON.parse(init.body!), view);
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("React", React);
  proofHooks.active = true;
  const tick = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
  const counts: number[] = [], onDecisionCount = (count: number) => { counts.push(count); };
  const render = () => { proofHooks.render(); const tree = ProofStage({ jobId, onDecisionCount }); proofHooks.effects(); return tree; };
  const find = (node: React.ReactNode, label: string): React.ReactElement<Record<string, unknown>> | undefined => {
    if (Array.isArray(node)) return node.map(child => find(child, label)).find(Boolean);
    if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
    if (node.type === "button" && node.props.children === label) return node;
    return find(node.props.children as React.ReactNode, label);
  };
  const press = async (label: string) => { (find(render(), label)!.props.onClick as () => void)(); await tick(); };
  const posts = () => fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(init!.body!));
  // The first render starts the panel's own read.
  const open = async () => { render(); await tick(); };
  return { view, counts, open, press, posts, tick, html: () => renderToStaticMarkup(render()), done: () => { proofHooks.active = false; proofHooks.reset(); } };
}
const ok = (value: unknown) => ({ ok: true, status: 200, json: async () => structuredClone(value) });

it("#1383: a lost Yes, then a saved No, then Yes again records Yes under a new command id", async () => {
  let lose = true;
  const panel = proofPanel(async (body, view) => {
    if (body.action === "answer_statement" && lose) { lose = false; throw new TypeError("network"); }
    view.statement = { id: "s", includesElectricalWork: body.includesElectricalWork, membershipId: "m", recordedAt: "t" };
    return ok(view);
  });
  try {
    await panel.open();
    await panel.press("Yes");
    await new Promise(resolve => setTimeout(resolve, 50)); await panel.tick();
    // Outside review A7.8: the saved state has no answer, but the press may still be saving: never "not saved".
    expect(panel.html()).toContain("couldn’t confirm your answer");
    expect(panel.html()).not.toContain("Your answer was not saved");
    await panel.press("No");
    expect(panel.html()).toContain("Builder’s statement: No.");
    await panel.press("Yes");
    const [lostYes, no, yes] = panel.posts();
    expect([lostYes.includesElectricalWork, no.includesElectricalWork, yes.includesElectricalWork]).toEqual([true, false, true]);
    expect(yes.commandId).not.toBe(lostYes.commandId);
    expect(new Set([lostYes.commandId, no.commandId, yes.commandId]).size).toBe(3);
  } finally { panel.done(); }
});

// Outside review A7.8: an answer whose response was lost after it was saved shows the saved answer, not "not saved".
it("a lost answer that was saved shows the saved answer; one that wasn't says so; an unreadable state says it is unknown", async () => {
  const lostAfterSave = proofPanel(async (body, view) => {
    view.statement = { id: "s", includesElectricalWork: body.includesElectricalWork, membershipId: "m", recordedAt: "2026-12-26T10:00:00.000Z" };
    throw new TypeError("network");
  });
  try {
    await lostAfterSave.open();
    await lostAfterSave.press("No");
    const html = lostAfterSave.html();
    expect(html).toContain("Builder’s statement: No.");
    expect(html).not.toContain("Your answer was not saved");
    expect(html).not.toContain('role="alert"');
  } finally { lostAfterSave.done(); }
  let reads = 0;
  const unreadable = proofPanel(async () => { throw new TypeError("network"); },
    async () => (reads++ === 0 ? ok({ scopeItemId: "s", statement: null, upload: null, completion: null, mandatoryDecisionCount: 1, realExternalActions: 0 })
      : { ok: false, status: 503, json: async () => ({ code: "PROOF_UNAVAILABLE" }) }));
  try {
    await unreadable.open();
    await unreadable.press("No");
    await new Promise(resolve => setTimeout(resolve, 1500)); await unreadable.tick();
    expect(unreadable.html()).toContain("could not read the saved state either");
    expect(unreadable.html()).not.toContain("Your answer was not saved");
  } finally { unreadable.done(); }
});

it("#1383: a retried press answered with its first receipt shows the saved state read afterwards", async () => {
  let lose = true;
  const historical = { scopeItemId: "x", mandatoryDecisionCount: 0, canChange: true, realExternalActions: 0, statement: null,
    upload: { id: "u", state: "verified", objectVersionId: "o", evidenceId: "e" }, completion: { id: "c", reviewRequired: false } };
  const panel = proofPanel(async (body, view) => {
    if (body.action === "select_generated" && lose) { lose = false; throw new TypeError("network"); }
    // Since the first answer was lost, the stage was completed and its proof invalidated elsewhere: the replayed
    // receipt is history; the read shows the review.
    view.upload = { id: "u", state: "verified", objectVersionId: "o", evidenceId: "e" };
    view.completion = { id: "c", reviewRequired: true };
    return ok(historical);
  });
  try {
    await panel.open();
    await panel.press("Attach generated practice image");
    expect(panel.html()).toContain("Complete Works could not confirm that. The latest state is shown");
    // The recovery read showed nothing attached yet (the lost write's state is set by the retry's server answer below).
    await panel.press("Attach generated practice image");
    const [first, retry] = panel.posts();
    expect(retry.commandId).toBe(first.commandId);
    expect(panel.html()).toContain('data-testid="stage-review">Proof needs review<');
  } finally { panel.done(); }
});

it("#1383: when the answer is lost and the recovery read fails too, the panel says the state is unknown", async () => {
  let reads = 0;
  const panel = proofPanel(async () => { throw new TypeError("network"); },
    async () => { reads++; if (reads === 1) return ok({ scopeItemId: "s", mandatoryDecisionCount: 1, canChange: true, realExternalActions: 0,
      statement: null, upload: null, completion: null }); throw new TypeError("network"); });
  try {
    await panel.open();
    await panel.press("Attach generated practice image");
    await new Promise(resolve => setTimeout(resolve, 600));
    const html = panel.html();
    expect(html).toContain("could not read the saved state either");
    expect(html).not.toContain("The latest state is shown");
  } finally { panel.done(); }
});

// Invite-to-paid walk, 23 Dec: before the scope is confirmed there is no proof record (404 NOT_FOUND). That is not a failed read.
it("a job with no proof record yet says so calmly, with no alert, while a real failed read still alerts", async () => {
  const notYet = proofPanel(async () => ok({}), async () => ({ ok: false, status: 404, headers: new Headers({ [PROOF_NOT_STARTED_HEADER]: "1" }), json: async () => ({ code: "NOT_FOUND" }) }));
  try {
    await notYet.open();
    const html = notYet.html();
    expect(html).toContain("You’ll add proof of the work once the job has started.");
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("could not load");
    // Opening-day rehearsal, 24 Dec: with no record there is nothing to attach, so the practice buttons don't show either.
    for (const label of ["Attach generated practice image", "Check file integrity", "Complete this stage"]) expect(html).not.toContain(label);
  } finally { notYet.done(); }
  const failed = proofPanel(async () => ok({}), async () => ({ ok: false, status: 503, json: async () => ({ code: "PROOF_UNAVAILABLE" }) }));
  try {
    await failed.open();
    await new Promise(resolve => setTimeout(resolve, 600)); await failed.tick();
    const html = failed.html();
    expect(html).toContain("This proof record could not load. Try again.");
    expect(html).not.toContain("once the job has started");
  } finally { failed.done(); }
  // Outside review B1.2: any other "not found" (no not-started mark) is a failed read, not "not yet", and tells the page no
  // decision count. The body stays {code:"NOT_FOUND"} for every caller (CI web-shards 6 at f504b4b38: UIWIRE-15 and the
  // practice journey read it as the calm pre-start answer), so the mark rides in a response header.
  const missing = proofPanel(async () => ok({}), async () => ({ ok: false, status: 404, json: async () => ({ code: "NOT_FOUND" }) }));
  try {
    await missing.open();
    await new Promise(resolve => setTimeout(resolve, 600)); await missing.tick();
    const html = missing.html();
    expect(html).toContain("This proof record could not load. Try again.");
    expect(html).not.toContain("once the job has started");
    expect(missing.counts).toEqual([]);
  } finally { missing.done(); }
  expect(notYet.counts).toEqual([0]);
});

// Invite-to-paid walk, 23 Dec: a builder's statement reads in plain words; the membership and server time sit behind Technical details.
it("shows the builder's statement with a readable date, and keeps the membership and server time behind Technical details", async () => {
  const panel = proofPanel(async () => ok({}));
  panel.view.statement = { includesElectricalWork: false, membershipId: "d1500000-0000-4000-8000-000000000003", recordedAt: "2026-12-23T13:01:30.699Z" };
  try {
    await panel.open();
    const html = panel.html();
    expect(html).toMatch(/Builder’s statement: No\. Recorded 23 Dec 2026, \d\d:01\.<\/p>/u);
    const details = html.slice(html.indexOf("<details>"));
    expect(html.indexOf("Membership")).toBeGreaterThan(html.indexOf("<details><summary>Technical details</summary>"));
    expect(details).toContain("d1500000-0000-4000-8000-000000000003");
    expect(details).toContain("Server time 2026-12-23T13:01:30.699Z");
  } finally { panel.done(); }
});

it("a pilot builder sees whether proof is done, not the practice bookkeeping list", async () => {
  const panel = proofPanel(async () => ok({}));
  panel.view.pilotProof = true;
  try {
    await panel.open();
    const html = panel.html();
    expect(html).toContain('data-testid="stage-status">Proof still needed.<');
    for (const word of ["External actions", "Required decisions", "Proof state", "Practice", "practice"]) expect(html).not.toContain(word);
  } finally { panel.done(); }
});

// Outside review B1.1: one panel kept across a job change never shows the job before: not its proof while the next
// job's read is waiting or has failed, and not a late answer to a press made on it.
it("after a job change, the job before's proof, late reads and late answers are never shown", async () => {
  const jobA = "11111111-1111-4111-8111-1111111111aa", jobB = "11111111-1111-4111-8111-1111111111bb";
  const viewA = { jobId: jobA, scopeItemId: "s", mandatoryDecisionCount: 1, realExternalActions: 0, canChange: true, requiredEvidenceType: "electrical_certificate",
    statement: { id: "st", includesElectricalWork: true, membershipId: "member-of-job-a", recordedAt: "2026-12-26T10:00:00.000Z" }, upload: null, completion: null };
  let job = jobA, releaseB: (value: unknown) => void = () => {}, releasePost: (value: unknown) => void = () => {};
  const counts: number[] = [];
  const fetch = vi.fn(async (path: string, init?: { method?: string }) => {
    if (init?.method === "POST") return new Promise(resolve => { releasePost = resolve; });
    if (path.includes(jobA)) return ok(viewA);
    return new Promise(resolve => { releaseB = resolve; });
  });
  vi.stubGlobal("fetch", fetch); vi.stubGlobal("React", React);
  proofHooks.active = true;
  const tick = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
  const render = () => { proofHooks.render(); const tree = ProofStage({ jobId: job, onDecisionCount: count => counts.push(count) }); proofHooks.effects(); return tree; };
  const html = () => renderToStaticMarkup(render());
  const find = (node: React.ReactNode, label: string): React.ReactElement<Record<string, unknown>> | undefined => {
    if (Array.isArray(node)) return node.map(child => find(child, label)).find(Boolean);
    if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
    if (node.type === "button" && node.props.children === label) return node;
    return find(node.props.children as React.ReactNode, label);
  };
  try {
    render(); await tick();
    expect(html()).toContain("member-of-job-a");
    // A press on job A whose answer comes back after the builder has opened job B.
    (find(render(), "No")!.props.onClick as () => void)(); await tick();
    job = jobB; render(); await tick();
    expect(html()).not.toContain("member-of-job-a");
    const countsAtSwitch = counts.length;
    releasePost(ok({ ...viewA, statement: { ...viewA.statement, includesElectricalWork: false } })); await tick();
    expect(html()).not.toContain("member-of-job-a");
    // Job B's read fails: its own error, still nothing of job A.
    releaseB({ ok: false, status: 503, json: async () => ({ code: "PROOF_UNAVAILABLE" }) });
    for (let i = 0; i < 4; i++) { await new Promise(resolve => setTimeout(resolve, 200)); await tick(); releaseB({ ok: false, status: 503, json: async () => ({ code: "PROOF_UNAVAILABLE" }) }); await tick(); }
    const failed = html();
    expect(failed).toContain("This proof record could not load. Try again.");
    expect(failed).not.toContain("member-of-job-a");
    expect(counts.length, "job A's late answer told the page nothing").toBe(countsAtSwitch);
  } finally { proofHooks.active = false; proofHooks.reset(); }
});

// Outside review round 2 (B1.1): job B has loaded; a late answer to a press made on job A, and that press's own reads,
// change nothing: B keeps its proof and its buttons, and no read of B is hidden.
it("a late answer from the job before never wipes the current job's loaded proof", async () => {
  const jobA = "11111111-1111-4111-8111-1111111111aa", jobB = "11111111-1111-4111-8111-1111111111bb";
  const base = { scopeItemId: "s", mandatoryDecisionCount: 1, realExternalActions: 0, canChange: true, requiredEvidenceType: "electrical_certificate",
    upload: null, completion: null };
  const viewA = { ...base, jobId: jobA, statement: { id: "a", includesElectricalWork: true, membershipId: "member-of-job-a", recordedAt: "2026-12-26T10:00:00.000Z" } };
  const viewB = { ...base, jobId: jobB, statement: { id: "b", includesElectricalWork: false, membershipId: "member-of-job-b", recordedAt: "2026-12-26T11:00:00.000Z" } };
  let job = jobA; const posts: ((value: unknown) => void)[] = [];
  const fetch = vi.fn(async (path: string, init?: { method?: string }) => {
    if (init?.method === "POST") return new Promise(resolve => { posts.push(resolve); });
    return ok(path.includes(jobA) ? viewA : viewB);
  });
  vi.stubGlobal("fetch", fetch); vi.stubGlobal("React", React);
  proofHooks.active = true;
  const tick = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
  const render = () => { proofHooks.render(); const tree = ProofStage({ jobId: job }); proofHooks.effects(); return tree; };
  const html = () => renderToStaticMarkup(render());
  const find = (node: React.ReactNode, label: string): React.ReactElement<Record<string, unknown>> | undefined => {
    if (Array.isArray(node)) return node.map(child => find(child, label)).find(Boolean);
    if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
    if (node.type === "button" && node.props.children === label) return node;
    return find(node.props.children as React.ReactNode, label);
  };
  try {
    render(); await tick();
    (find(render(), "No")!.props.onClick as () => void)(); await tick();
    (find(render(), "Yes")!.props.onClick as () => void)(); await tick();
    job = jobB; render(); await tick(); render(); await tick();
    expect(html()).toContain("member-of-job-b");
    const readsBefore = fetch.mock.calls.filter(([path, init]) => init?.method !== "POST" && String(path).includes(jobA)).length;
    posts[0]!(ok({ ...viewA, statement: { ...viewA.statement, includesElectricalWork: false } })); await tick();
    posts[1]!(Promise.reject(new TypeError("network"))); await tick();
    await new Promise(resolve => setTimeout(resolve, 50)); await tick();
    const shown = html();
    expect(shown).toContain("member-of-job-b");
    expect(shown).not.toContain("member-of-job-a");
    expect(shown).not.toContain('role="alert"');
    expect(find(render(), "Yes")!.props.disabled).toBeFalsy();
    expect(fetch.mock.calls.filter(([path, init]) => init?.method !== "POST" && String(path).includes(jobA)).length, "no read of job A after leaving it").toBe(readsBefore);
  } finally { proofHooks.active = false; proofHooks.reset(); }
});

// Outside review round 2 (A7.1): a reviewed stage showing a checked file that isn't what the stage needs offers Add, not Use.
it("a stage needing review with an unsuitable or unidentified file offers Add, never Use", async () => {
  const shown = async (upload: Record<string, unknown>, completion: Record<string, unknown>) => {
    const panel = proofPanel(async () => ok({}));
    Object.assign(panel.view, { pilotProof: true, statement: { includesElectricalWork: true, membershipId: "m", recordedAt: "2026-12-26T10:00:00.000Z" },
      requiredEvidenceType: "electrical_certificate", upload: { state: "verified", objectVersionId: "o2", ...upload }, completion });
    try { await panel.open(); return panel.html(); } finally { panel.done(); }
  };
  // Round 3: suitability must be stated (an absent flag is not "suitable"), and a file with no identity is never offered.
  for (const [upload, completion] of [
    [{ id: "u2", evidenceId: "e2", matchesRequirement: false }, { id: "c", reviewRequired: true, evidenceId: "e1" }],
    [{ id: "u2", evidenceId: "e2" }, { id: "c", reviewRequired: true, evidenceId: "e1" }],
    [{ id: "u2", evidenceId: null, matchesRequirement: true }, { id: "c", reviewRequired: true, evidenceId: null }],
  ] as const) {
    const html = await shown(upload, completion);
    expect(html).not.toContain("Use it for this job");
    expect(html).toMatch(/data-testid="proof-add"(?![^>]*disabled)[^>]*>Add the electrical certificate</u);
  }
});

// Outside review A7.1 round 3: a reviewed completion whose own file can't be identified must not block replacement for
// good. A checked, suitable, identified new file is offered, and using it completes the stage (the server refuses a
// further attachment once suitable proof is checked, so Add alone would leave the builder stuck).
it("a reviewed completion with no file identity still lets a checked suitable file complete the stage", async () => {
  const panel = proofPanel(async (body, view) => {
    if (body.action === "complete") view.completion = { id: "c2", reviewRequired: false, evidenceId: body.evidenceId };
    return ok(view);
  });
  Object.assign(panel.view, { pilotProof: true, statement: { includesElectricalWork: true, membershipId: "m", recordedAt: "2026-12-26T10:00:00.000Z" },
    requiredEvidenceType: "electrical_certificate", upload: { id: "u2", state: "verified", objectVersionId: "o2", evidenceId: "e2", matchesRequirement: true },
    completion: { id: "c", reviewRequired: true, evidenceId: null } });
  try {
    await panel.open();
    let html = panel.html();
    expect(html).toContain("Use it for this job");
    expect(html).toMatch(/data-testid="proof-add"[^>]*disabled/u);
    await panel.press("Use it for this job");
    expect(panel.posts().at(-1)).toMatchObject({ action: "complete", evidenceId: "e2" });
    html = panel.html();
    expect(html).toContain('data-testid="stage-status">Proof added.<');
    expect(html).not.toContain("Use it for this job");
    expect(html).not.toContain('data-testid="proof-add"');
  } finally { panel.done(); }
});

// Outside review A7.7 round 3: the wrong-file lines don't know who added the file either.
it("the pilot wrong-file lines never say who added the file", async () => {
  for (const requiredEvidenceType of ["electrical_certificate", "completion_photo"]) {
    const panel = proofPanel(async () => ok({}));
    Object.assign(panel.view, { pilotProof: true, statement: { includesElectricalWork: requiredEvidenceType === "electrical_certificate", membershipId: "m", recordedAt: "2026-12-26T10:00:00.000Z" },
      requiredEvidenceType, upload: { id: "u", state: "verified", objectVersionId: "o", evidenceId: "e", matchesRequirement: false } });
    try {
      await panel.open();
      const html = panel.html();
      expect(html).toContain('data-testid="proof-wrong-file"');
      expect(html).not.toMatch(/\byou added\b/u);
    } finally { panel.done(); }
  }
});

// Outside review A7.8 round 3: the lost answer's own read of the saved answer never replaces a newer read of the same job,
// and "the saved answer is shown" is said only when one is saved.
it("a lost answer's slow recovery read never replaces a newer read, and says so plainly when nothing is saved", async () => {
  const events = new EventTarget();
  vi.stubGlobal("window", events);
  let hold: ((value: unknown) => void) | undefined, holding = false;
  const newer = { includesElectricalWork: true, membershipId: "m", recordedAt: "2026-12-26T11:00:00.000Z" };
  const panel = proofPanel(async () => { throw new TypeError("network"); }, async () => {
    if (holding) { holding = false; return new Promise(resolve => { hold = resolve; }); }
    return ok({ ...panel.view, statement: newer, mandatoryDecisionCount: 0 });
  });
  try {
    await panel.open();
    holding = true;
    await panel.press("No");
    // Another panel saved meanwhile: this one reads again and shows the newer state.
    events.dispatchEvent(new CustomEvent(PROOF_CHANGED, { detail: { jobId: "11111111-1111-4111-8111-111111111111", source: {} } }));
    await panel.tick();
    expect(panel.html()).toContain("Builder’s statement: Yes.");
    // The held recovery read now answers with the older state (no answer saved): it must not replace the newer one.
    hold!(ok({ ...panel.view, statement: null, mandatoryDecisionCount: 1 }));
    await panel.tick();
    expect(panel.html()).toContain("Builder’s statement: Yes.");
    expect(panel.counts.at(-1)).toBe(0);
  } finally { panel.done(); }
  // With nothing saved, the message doesn't claim a saved answer is shown.
  const lost = proofPanel(async () => { throw new TypeError("network"); });
  try {
    await lost.open();
    await lost.press("Yes");
    await new Promise(resolve => setTimeout(resolve, 50)); await lost.tick();
    const html = lost.html();
    expect(html).toContain("Complete Works couldn’t confirm your answer.");
    expect(html).not.toContain("The saved answer is shown");
  } finally { lost.done(); }
});

// Outside review A7.1: a completed stage whose proof needs review must not leave a pilot builder stuck. They can add new
// proof, and use a new checked file; the file the stage was completed with is never offered again.
it("a pilot stage needing review asks for new proof, offers Add, and never offers the reviewed file again", async () => {
  const shown = async (upload: Record<string, unknown>, completion: Record<string, unknown>) => {
    const panel = proofPanel(async () => ok({}));
    Object.assign(panel.view, { pilotProof: true, statement: { includesElectricalWork: false, membershipId: "m", recordedAt: "2026-12-26T10:00:00.000Z" },
      requiredEvidenceType: "completion_photo", upload: { state: "verified", matchesRequirement: true, ...upload }, completion });
    try { await panel.open(); return panel.html(); } finally { panel.done(); }
  };
  let html = await shown({ id: "u", objectVersionId: "o", evidenceId: "e1" }, { id: "c", reviewRequired: true, evidenceId: "e1" });
  expect(html).toContain('data-testid="stage-status">This proof needs replacing. Add a new one.<');
  expect(html).toMatch(/data-testid="proof-add"(?![^>]*disabled)[^>]*>Add a completion photo</u);
  expect(html).not.toContain("Use it for this job");
  for (const word of ["Decision", "rework", "Practice", "practice"]) expect(html).not.toContain(word);
  // A new file was added and checked: that one can be used.
  html = await shown({ id: "u2", objectVersionId: "o2", evidenceId: "e2" }, { id: "c", reviewRequired: true, evidenceId: "e1" });
  expect(html).toContain("Use it for this job");
  // Once the stage is completed again without review, it is done.
  html = await shown({ id: "u2", objectVersionId: "o2", evidenceId: "e2" }, { id: "c2", reviewRequired: false, evidenceId: "e2" });
  expect(html).toContain('data-testid="stage-status">Proof added.<');
  expect(html).not.toContain('data-testid="proof-add"');
  expect(html).not.toContain("Use it for this job");
});

// v2/main web-shards (5): after "Start this job" the pre-start panel gives way to the editor's panel. A press made in the
// panel that is going away can still be saving when the new panel takes its first read; the new panel then said
// "Not attached" until a reload. A saved command now tells the job's other proof panels to read again.
it("a saved attach makes the job's other proof panels read again, and a panel ignores its own and other jobs' news", async () => {
  const events = new EventTarget();
  vi.stubGlobal("window", events);
  const heard: unknown[] = [];
  events.addEventListener(PROOF_CHANGED, event => heard.push((event as CustomEvent).detail));
  const panel = proofPanel(async (body, view) => {
    view.upload = { id: "u", state: "pending", objectVersionId: "o", evidenceId: null };
    return ok(view);
  });
  try {
    await panel.open();
    const reads = () => (globalThis.fetch as unknown as { mock: { calls: [string, { method?: string }?][] } }).mock.calls.filter(([, init]) => init?.method !== "POST").length;
    const before = reads();
    await panel.press("Attach generated practice image");
    expect(panel.html()).toContain('data-testid="proof-state">Uploading<');
    // It told the others, and did not read again because of its own news.
    expect(heard).toEqual([{ jobId: "11111111-1111-4111-8111-111111111111", source: expect.any(Object) }]);
    expect(reads()).toBe(before);
    // News of another job is ignored; news of this job from another panel makes it read again.
    events.dispatchEvent(new CustomEvent(PROOF_CHANGED, { detail: { jobId: "22222222-2222-4222-8222-222222222222", source: {} } }));
    await panel.tick();
    expect(reads()).toBe(before);
    events.dispatchEvent(new CustomEvent(PROOF_CHANGED, { detail: { jobId: "11111111-1111-4111-8111-111111111111", source: {} } }));
    await panel.tick();
    expect(reads()).toBe(before + 1);
  } finally { panel.done(); }
});

// Codex outside review BA11 P2: a photo still being shrunk when the builder moves to another job is never sent, to
// either job, and the panel stays busy until the upload starts.
const shrink = vi.hoisted(() => ({ release: undefined as undefined | ((blob: Blob) => void) }));
vi.mock("./pilot-proof-file", async original => ({ ...await original<typeof import("./pilot-proof-file")>(),
  shrinkProofPhoto: () => new Promise<Blob>(resolve => { shrink.release = resolve; }) }));
it("a photo still being prepared when the builder moves to another job is never uploaded", async () => {
  const jobA = "11111111-1111-4111-8111-1111111111aa", jobB = "11111111-1111-4111-8111-1111111111bb";
  const view = (jobId: string) => ({ jobId, scopeItemId: "s", mandatoryDecisionCount: 1, realExternalActions: 0, canChange: true, pilotProof: true,
    requiredEvidenceType: "electrical_certificate", upload: null, completion: null,
    statement: { id: "s", includesElectricalWork: true, membershipId: "m", recordedAt: "2026-12-26T10:00:00.000Z" } });
  let job = jobA;
  const fetch = vi.fn(async (path: string, init?: { method?: string }) => init?.method === "POST" ? ok({}) : ok(view(path.includes(jobA) ? jobA : jobB)));
  vi.stubGlobal("fetch", fetch); vi.stubGlobal("React", React);
  proofHooks.active = true;
  const tick = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
  const render = () => { proofHooks.render(); const tree = ProofStage({ jobId: job }); proofHooks.effects(); return tree; };
  const input = (node: React.ReactNode): React.ReactElement<Record<string, unknown>> | undefined => {
    if (Array.isArray(node)) return node.map(input).find(Boolean);
    if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
    if (node.type === "input" && node.props["data-testid"] === "proof-file") return node;
    return input(node.props.children as React.ReactNode);
  };
  try {
    render(); await tick();
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], "certificate.jpg", { type: "image/jpeg" });
    (input(render())!.props.onChange as (event: unknown) => void)({ currentTarget: { files: [file], value: "x" } }); await tick();
    expect(renderToStaticMarkup(render())).toMatch(/data-testid="proof-add"[^>]*disabled/u);
    job = jobB; render(); await tick(); render(); await tick();
    shrink.release!(new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" })); await tick();
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
  } finally { proofHooks.active = false; proofHooks.reset(); }
});

// Codex outside review BA11 P2: a stale panel told to answer the electrical question first shows that, not a file refusal.
it("shows the server's ask to answer the electrical question first", async () => {
  const message = "Answer the electrical work question first, then add the photo it asks for.";
  const panel = proofPanel(async () => ({ ok: false, status: 409, json: async () => ({ code: "V2_PROOF_STATEMENT_REQUIRED", message }) }));
  Object.assign(panel.view, { canChange: true });
  try {
    await panel.open();
    await panel.press("Yes");
    expect(panel.html()).toContain(message);
  } finally { panel.done(); }
});

it("lets a pilot job with a prior example and no statement answer Yes only", async () => {
  const panel = proofPanel(async () => ok({}));
  Object.assign(panel.view, { pilotProof: true, canChange: false, statement: null, upload: null });
  try {
    await panel.open();
    expect(panel.html()).toMatch(/<fieldset(?![^>]*disabled)[^>]*>/u);
    expect(panel.html()).toMatch(/<button(?![^>]*disabled)[^>]*>Yes</u);
    expect(panel.html()).toMatch(/<button[^>]*disabled[^>]*>No</u);
  } finally { panel.done(); }
});

it("keeps the interrupted photo recoverable before adding a certificate", async () => {
  const panel = proofPanel(async () => ok({}));
  Object.assign(panel.view, { pilotProof: true, statement: { includesElectricalWork: true, membershipId: "m", recordedAt: "2026-12-26T10:00:00Z" },
    upload: { id: "photo", state: "quarantined", objectVersionId: "v", matchesRequirement: false, replaceable: false } });
  try {
    await panel.open();
    expect(panel.html()).toContain("Finish saving it");
    expect(panel.html()).toMatch(/data-testid="proof-add"[^>]*disabled/u);
  } finally { panel.done(); }
});

it("still allows the pilot No to Yes correction after the photo completed the stage", async () => {
  const panel = proofPanel(async () => ok({}));
  Object.assign(panel.view, { pilotProof: true, canChange: false, requiredEvidenceType: "completion_photo",
    statement: { includesElectricalWork: false, membershipId: "m", recordedAt: "2026-12-26T10:00:00Z" },
    completion: { id: "c", reviewRequired: false, evidenceId: "photo" } });
  try {
    await panel.open();
    expect(panel.html()).toMatch(/<fieldset(?![^>]*disabled)[^>]*>/u);
    expect(panel.html()).toMatch(/<button(?![^>]*disabled)[^>]*>Yes</u);
  } finally { panel.done(); }
});

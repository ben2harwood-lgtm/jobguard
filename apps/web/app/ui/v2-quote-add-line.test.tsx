import * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { quoteAddLineCommandV1 } from "@jobguard/db";
import { addedLine, addLineAddedText, addLineCommand, addLineProblemText, afterSaveLines, descriptionAfterAdd, withAddedScope } from "./v2-quote-add-line";
import { postAddLine, V2QuoteAddLine } from "./v2-quote-add-line-panel";

const sent = vi.hoisted(() => ({ bodies: [] as Array<{ commandId: string }>, answers: [] as Array<() => Promise<Response>> }));
vi.mock("./job-page-fetch", () => ({ jobPageFetch: (_url: string, init: { body: string }) => {
  sent.bodies.push(JSON.parse(init.body));
  return sent.answers.shift()!();
} }));

const item = { scopeItemId: "10000000-0000-8000-8000-000000000001", scopeRevisionId: "10000000-0000-8000-8000-000000000002",
  description: "Skip or waste removal" };

describe("V2-C6 add a line to the quote", () => {
  it("builds the strict command, trimmed, with the prompt only when there is one", () => {
    const typed = addLineCommand("  Skip hire  ");
    expect(quoteAddLineCommandV1.parse(typed)).toEqual({ version: "v2-quote-add-line.v1", commandId: typed.commandId, description: "Skip hire" });
    expect(addLineCommand("Skip or waste removal", "waste").promptId).toBe("waste");
    expect(quoteAddLineCommandV1.safeParse({ ...typed, description: " " }).success).toBe(false);
    expect(quoteAddLineCommandV1.safeParse({ ...typed, description: "x".repeat(501) }).success).toBe(false);
    expect(quoteAddLineCommandV1.safeParse({ ...typed, promptId: "Waste Removal" }).success).toBe(false);
    expect(quoteAddLineCommandV1.safeParse({ ...typed, unitRatePence: 100 }).success).toBe(false);
  });

  it("makes an included, unpriced line added by the builder", () => {
    expect(addedLine(item)).toMatchObject({ scopeItemId: item.scopeItemId, scopeRevisionId: item.scopeRevisionId, origin: "human",
      included: true, quantity: "1", unit: "item", unitRatePence: null, rateProvenance: null });
  });

  it("shows confirmed scope missing from the saved revision once, after the saved lines", () => {
    const saved = [{ ...addedLine(item), scopeItemId: "10000000-0000-8000-8000-000000000003", origin: "captured" as const }];
    const merged = withAddedScope(saved, [item, { ...item, scopeItemId: saved[0]!.scopeItemId }]);
    expect(merged.map(line => [line.scopeItemId, line.origin])).toEqual([[saved[0]!.scopeItemId, "captured"], [item.scopeItemId, "human"]]);
    expect(withAddedScope(merged, [item])).toHaveLength(2);
  });

  it("shows an added line unpriced even though its scope row stores 0", () => {
    // The workspace reports the scope revision's stored 0; the editor line must stay null so preview stays blocked.
    const fromWorkspace = { ...item, quantity: "1", unit: "item", unitRatePence: 0 };
    expect(withAddedScope([], [fromWorkspace]).map(line => [line.unitRatePence, line.rateProvenance])).toEqual([[null, null]]);
  });

  it("keeps a line added while a draft save was in flight", () => {
    const savedLine = { ...addedLine(item), scopeItemId: "10000000-0000-8000-8000-000000000003", unitRatePence: 4500 };
    const lateItem = { ...item, scopeItemId: "10000000-0000-8000-8000-000000000004", description: "Parking permit" };
    // The save response knew nothing of the late add; the form gained it while the save was in flight.
    const lines = afterSaveLines([savedLine], [{ ...item, scopeItemId: savedLine.scopeItemId }], [{ ...savedLine, unitRatePence: 1 }, addedLine(lateItem)]);
    expect(lines.map(line => [line.scopeItemId, line.unitRatePence])).toEqual([[savedLine.scopeItemId, 4500], [lateItem.scopeItemId, null]]);
    expect(afterSaveLines([savedLine], [item], [savedLine]).map(line => line.scopeItemId)).toEqual([savedLine.scopeItemId, item.scopeItemId]);
  });

  it("says what happened in plain words", () => {
    expect(addLineAddedText("Skip hire")).toBe("Skip hire added without a price. Price it or exclude it with a reason, then save a draft revision.");
    expect(addLineProblemText("QUOTE_NOT_EDITABLE")).toBe("Not added: this quote has been sent or accepted. Add it as a change to the job instead.");
    expect(addLineProblemText("QUOTE_ADD_LINE_INVALID")).toBe("Not added: describe the line in 1 to 500 characters.");
    expect(addLineProblemText("QUOTE_COMMAND_CONFLICT")).toContain("already used");
    expect(addLineProblemText("SOMETHING_ELSE")).toBe("Not added. Nothing was changed. Try again.");
    expect(addLineProblemText(undefined)).toBe("We could not confirm the line was added. Retry it: the same line will not be added twice.");
  });

  it("a prompt pressed again retries its unconfirmed add with the same command id, and only a settled answer starts a new one", async () => {
    sent.bodies.length = 0;
    const receipt = (status: number, body: unknown) => () => Promise.resolve(new Response(JSON.stringify(body), { status }));
    sent.answers.push(() => Promise.reject(new TypeError("network")), receipt(502, {}), receipt(201, item),
      receipt(409, { code: "QUOTE_NOT_EDITABLE" }), receipt(201, item));
    expect((await postAddLine("job-1", "Skip or waste removal", "waste")).line).toBeNull();
    expect((await postAddLine("job-1", " Skip or waste removal ", "waste")).line).toBeNull();
    expect((await postAddLine("job-1", "Skip or waste removal", "waste")).line?.scopeItemId).toBe(item.scopeItemId);
    const refused = await postAddLine("job-1", "Skip or waste removal", "waste");
    expect(refused.notice).toContain("has been sent or accepted");
    await postAddLine("job-1", "Skip or waste removal", "waste");
    const ids = sent.bodies.map(body => body.commandId);
    expect(new Set(ids.slice(0, 3)).size).toBe(1);
    expect(ids[3]).not.toBe(ids[0]);
    expect(ids[4]).not.toBe(ids[3]);
  });

  it("keeps the next line the builder typed while an earlier add was still pending", async () => {
    let answer!: (response: Response) => void;
    sent.answers.push(() => new Promise<Response>(resolve => { answer = resolve; }));
    let box = "Skip hire";
    const pending = postAddLine("job-typing", box);
    box = "Scaffold tower";
    answer(new Response(JSON.stringify({ ...item, description: "Skip hire" }), { status: 201 }));
    const result = await pending;
    expect(result.line).not.toBeNull();
    box = descriptionAfterAdd(box, "Skip hire");
    expect(box).toBe("Scaffold tower");
    expect(descriptionAfterAdd("Skip hire", "Skip hire")).toBe("");
  });

  it("renders the box with a labelled input and a disabled button until something is typed", () => {
    vi.stubGlobal("React", React);
    const html = renderToStaticMarkup(<V2QuoteAddLine jobId="job" onAdded={vi.fn()}/>);
    vi.unstubAllGlobals();
    expect(html).toContain("<h2 id=\"quote-add-line-title\">Add a line</h2>");
    expect(html).toContain("aria-label=\"Describe the line to add\"");
    expect(html).toMatch(/<button type="button" disabled="">Add this line<\/button>/u);
  });
});

// QE-01: a lost answer followed by a reload must not add the line twice, and two identical lines added on purpose
// must stay two lines. Each add is its own attempt with its own command id; an unsettled attempt is kept in this tab's
// session storage under that id, and after a reload the add box replays it once.
describe("QE-01: an unconfirmed add survives a reload", () => {
  function memoryStorage() {
    const values = new Map<string, string>();
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); }, clear: () => values.clear(), key: () => null, get length() { return values.size; } } as Storage;
  }
  const receipt = (status: number, body: unknown) => () => Promise.resolve(new Response(JSON.stringify(body), { status }));
  const second = { ...item, scopeItemId: "10000000-0000-8000-8000-000000000003", scopeRevisionId: "10000000-0000-8000-8000-000000000004" };
  const replayAll = async (panel: typeof import("./v2-quote-add-line-panel.js"), jobId: string) =>
    (await Promise.all(panel.replayUnsettledAddLines(jobId))).map(answer => answer.result);
  const reload = async () => {
    vi.resetModules();
    return { lines: await import("./v2-quote-add-line.js"), panel: await import("./v2-quote-add-line-panel.js") };
  };

  it("adds two identical lines added on purpose as two lines, each with its own command id", async () => {
    vi.stubGlobal("window", { sessionStorage: memoryStorage() });
    try {
      const { panel } = await reload();
      sent.bodies.length = 0;
      sent.answers.push(receipt(201, { ...item, description: "Hang a door" }), receipt(201, { ...second, description: "Hang a door" }));
      const first = await panel.postAddLine("job-doors", "Hang a door");
      const again = await panel.postAddLine("job-doors", "Hang a door");
      expect([first.line?.scopeItemId, again.line?.scopeItemId]).toEqual([item.scopeItemId, second.scopeItemId]);
      expect(new Set(sent.bodies.map(body => body.commandId)).size).toBe(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it("after a lost answer and a reload, replays that add once under its own id, then a new identical add is a new line", async () => {
    const sessionStorage = memoryStorage();
    vi.stubGlobal("window", { sessionStorage });
    try {
      const before = await reload();
      sent.bodies.length = 0;
      sent.answers.push(() => Promise.reject(new TypeError("network")));
      expect((await before.panel.postAddLine("job-qe", "Skip hire", "waste")).line).toBeNull();
      const lost = sent.bodies[0]!.commandId;
      const after = await reload(); // the page reloaded: this page has no attempts of its own
      expect(await (await reload()).lines.takeStoredAddLineCommands("job-other")).toEqual([]); // another job's page takes nothing
      sent.answers.push(receipt(201, { ...item, description: "Skip hire" }));
      const replayed = await replayAll(after.panel, "job-qe");
      expect(replayed.map(result => result.line?.scopeItemId)).toEqual([item.scopeItemId]);
      expect(sent.bodies[1]).toMatchObject({ commandId: lost, description: "Skip hire", promptId: "waste" });
      expect(sessionStorage.getItem(after.lines.ADD_LINE_UNSETTLED_STORE)).toBeNull();
      expect(await replayAll((await reload()).panel, "job-qe")).toEqual([]); // settled: nothing left to replay
      // The builder now adds the same words on purpose: a fresh attempt, so a second line.
      sent.answers.push(receipt(201, { ...second, description: "Skip hire" }));
      expect((await after.panel.postAddLine("job-qe", "Skip hire", "waste")).line?.scopeItemId).toBe(second.scopeItemId);
      expect(sent.bodies[2]!.commandId).not.toBe(lost);
    } finally { vi.unstubAllGlobals(); }
  });

  it("an unsettled replay stays saved, Retry resends its own id, and a deliberate identical add meanwhile is a new line", async () => {
    const sessionStorage = memoryStorage();
    vi.stubGlobal("window", { sessionStorage });
    try {
      const before = await reload();
      sent.bodies.length = 0;
      sent.answers.push(() => Promise.reject(new TypeError("network")), receipt(502, {}));
      const lost = await before.panel.postAddLine("job-qe", "Fit a tap");
      expect(lost.unsettled?.commandId).toBe(sent.bodies[0]!.commandId);
      const after = await reload();
      const [replayed] = await replayAll(after.panel, "job-qe");
      expect(replayed!.line).toBeNull();
      expect(replayed!.unsettled?.commandId).toBe(sent.bodies[0]!.commandId);
      // Codex P1: while that replay is unresolved, the builder adds the same words on purpose. It is a new attempt,
      // so the server adds a second line instead of replaying the first one.
      sent.answers.push(receipt(201, { ...second, description: "Fit a tap" }));
      expect((await after.panel.postAddLine("job-qe", "Fit a tap")).line?.scopeItemId).toBe(second.scopeItemId);
      expect(sent.bodies[2]!.commandId).not.toBe(sent.bodies[0]!.commandId);
      // Retry sends the unconfirmed attempt under its own id, and settles it.
      sent.answers.push(receipt(201, { ...item, description: "Fit a tap" }));
      expect((await after.panel.sendAddLine("job-qe", replayed!.unsettled!)).line?.scopeItemId).toBe(item.scopeItemId);
      expect(sent.bodies[3]!.commandId).toBe(sent.bodies[0]!.commandId);
      expect(sessionStorage.getItem(after.lines.ADD_LINE_UNSETTLED_STORE)).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it("replays once per page load: a remounted box gets the same answers, nothing is sent twice", async () => {
    const sessionStorage = memoryStorage();
    vi.stubGlobal("window", { sessionStorage });
    try {
      const before = await reload();
      sent.bodies.length = 0;
      sent.answers.push(() => Promise.reject(new TypeError("network")));
      await before.panel.postAddLine("job-remount", "Fit a tap");
      const after = await reload();
      let answer!: (response: Response) => void;
      sent.answers.push(() => new Promise<Response>(resolve => { answer = resolve; }));
      const first = after.panel.replayUnsettledAddLines("job-remount"); // the first effect, then cleaned up
      const second = after.panel.replayUnsettledAddLines("job-remount"); // the remounted box
      expect(second).toBe(first);
      answer(new Response(JSON.stringify({ ...item, description: "Fit a tap" }), { status: 201 }));
      expect((await Promise.all(second)).map(answer => answer.result.line?.scopeItemId)).toEqual([item.scopeItemId]);
      expect(sent.bodies).toHaveLength(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it("each replayed add is answered on its own: a slow one does not hold back a line already added", async () => {
    // Codex P1 (round 3): with Promise.all, a stalled second replay hid the first one's recovered line, and its prompt
    // could be pressed again under a fresh id. Each attempt now has its own answer, shown as soon as it arrives.
    const sessionStorage = memoryStorage();
    vi.stubGlobal("window", { sessionStorage });
    try {
      const before = await reload();
      sent.bodies.length = 0;
      sent.answers.push(() => Promise.reject(new TypeError("network")), () => Promise.reject(new TypeError("network")));
      await before.panel.postAddLine("job-two", "Parking permit", "parking");
      await before.panel.postAddLine("job-two", "Skip hire", "waste");
      const after = await reload();
      sent.answers.push(receipt(201, { ...item, description: "Parking permit" }), () => new Promise<Response>(() => {}));
      const [parking, skip] = after.panel.replayUnsettledAddLines("job-two");
      const answer = await parking!;
      expect([answer.command.description, answer.result.line?.scopeItemId]).toEqual(["Parking permit", item.scopeItemId]);
      expect(await Promise.race([skip!.then(() => "answered"), Promise.resolve("still pending")])).toBe("still pending");
    } finally { vi.unstubAllGlobals(); }
  });

  it("the editor replays saved adds only after a successful read of the latest quote load", async () => {
    // Codex P1/P2: a replay that lands before the quote load, or before an overlapping older load finishes, would be
    // overwritten by the older saved lines; a failed read must not lead to a write. There is no DOM harness in this
    // package, so pin the wiring: the box waits for linesLoaded, which only the latest successful load sets.
    const { readFile } = await import("node:fs/promises");
    const editor = await readFile("app/ui/quote-editor.tsx", "utf8");
    const panel = await readFile("app/ui/v2-quote-add-line-panel.tsx", "utf8");
    expect(editor).toContain("<V2QuoteAddLine jobId={jobId} ready={linesLoaded} onAdded=");
    expect(panel).toMatch(/useEffect\(\(\) => \{\n\s+if \(!ready\) return;/u);
    expect(editor).toContain("const seq = ++quoteLoadSeq.current; const latestLoad = () => currentJob() && seq === quoteLoadSeq.current;");
    const load = editor.slice(editor.indexOf("async function loadQuote()"), editor.indexOf("void loadQuote();"));
    expect(load).not.toMatch(/currentJob\(\)\)return/u); // every early return in the load checks it is the latest
    expect(load.match(/setLinesLoaded\(true\)/gu)).toHaveLength(2); // after the lines are set, never in catch/finally
    expect(load.slice(load.indexOf("catch"))).not.toContain("setLinesLoaded");
  });

  it("drops a saved entry that is not exactly a command under its own id, and works when storage is unreadable", async () => {
    const sessionStorage = memoryStorage();
    vi.stubGlobal("window", { sessionStorage });
    try {
      const { lines } = await reload();
      const id = "10000000-0000-4000-8000-0000000000aa";
      sessionStorage.setItem(lines.ADD_LINE_UNSETTLED_STORE, JSON.stringify({
        [id]: { jobId: "job-qe", command: { version: "v2-quote-add-line.v1", commandId: "10000000-0000-4000-8000-0000000000bb", description: "Fit a tap" } },
        "not-a-uuid": { jobId: "job-qe", command: { version: "v2-quote-add-line.v1", commandId: "not-a-uuid", description: "Fit a tap" } },
      }));
      expect(lines.takeStoredAddLineCommands("job-qe")).toEqual([]);
      expect(sessionStorage.getItem(lines.ADD_LINE_UNSETTLED_STORE)).toBeNull();
      sessionStorage.setItem(lines.ADD_LINE_UNSETTLED_STORE, "{broken");
      expect((await reload()).lines.takeStoredAddLineCommands("job-qe")).toEqual([]);
      vi.stubGlobal("window", { get sessionStorage(): Storage { throw new Error("blocked"); } });
      const blocked = (await reload()).lines;
      const command = blocked.pendingAddLineCommand("job-qe", "Fit a tap", "tap");
      expect(blocked.pendingAddLineCommand("job-qe", "Fit a tap", "tap")).toEqual(command);
      expect(blocked.pendingAddLineCommand("job-qe", "Fit a tap").commandId).not.toBe(command.commandId);
      expect(blocked.takeStoredAddLineCommands("job-qe")).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });
});

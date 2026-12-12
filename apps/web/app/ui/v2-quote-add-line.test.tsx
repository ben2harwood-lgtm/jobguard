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
// session storage under that id. Nothing is resent on its own: the add box lists unsettled attempts with a Retry
// button each, which resends under the attempt's own id. A prompt pressed again resends its own unsettled attempt.
describe("QE-01: an unconfirmed add survives a reload", () => {
  function memoryStorage() {
    const values = new Map<string, string>();
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); }, clear: () => values.clear(), key: () => null, get length() { return values.size; } } as Storage;
  }
  const receipt = (status: number, body: unknown) => () => Promise.resolve(new Response(JSON.stringify(body), { status }));
  const second = { ...item, scopeItemId: "10000000-0000-8000-8000-000000000003", scopeRevisionId: "10000000-0000-8000-8000-000000000004" };
  const reload = async () => {
    vi.resetModules();
    return { lines: await import("./v2-quote-add-line.js"), panel: await import("./v2-quote-add-line-panel.js") };
  };
  const ids = (commands: Array<{ commandId: string }>) => commands.map(command => command.commandId);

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

  it("after a lost answer and a reload, nothing is sent on its own; Retry resends the attempt under its own id", async () => {
    const sessionStorage = memoryStorage();
    vi.stubGlobal("window", { sessionStorage });
    try {
      const before = await reload();
      sent.bodies.length = 0;
      sent.answers.push(() => Promise.reject(new TypeError("network")));
      const lost = await before.panel.postAddLine("job-qe", "Fit a tap");
      expect(lost.unsettled?.commandId).toBe(sent.bodies[0]!.commandId);
      const after = await reload(); // the page reloaded: this page has no attempts of its own
      expect((await reload()).lines.unsettledAddLineCommands("job-other")).toEqual([]); // another job lists nothing
      const listed = after.lines.unsettledAddLineCommands("job-qe");
      expect(ids(listed)).toEqual([sent.bodies[0]!.commandId]);
      expect(sent.bodies).toHaveLength(1); // listing sends nothing
      // A deliberate identical typed add meanwhile is a new attempt, so a second line.
      sent.answers.push(receipt(201, { ...second, description: "Fit a tap" }));
      expect((await after.panel.postAddLine("job-qe", "Fit a tap")).line?.scopeItemId).toBe(second.scopeItemId);
      expect(sent.bodies[1]!.commandId).not.toBe(sent.bodies[0]!.commandId);
      // Retry resends the lost attempt under its own id; the server replays it, and it is settled.
      sent.answers.push(receipt(201, { ...item, description: "Fit a tap" }));
      expect((await after.panel.sendAddLine("job-qe", listed[0]!)).line?.scopeItemId).toBe(item.scopeItemId);
      expect(sent.bodies[2]!.commandId).toBe(sent.bodies[0]!.commandId);
      expect(after.lines.unsettledAddLineCommands("job-qe")).toEqual([]);
      expect(sessionStorage.getItem(after.lines.ADD_LINE_UNSETTLED_STORE)).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it("a prompt pressed again after a reload resends its saved attempt, so it is never added twice", async () => {
    const sessionStorage = memoryStorage();
    vi.stubGlobal("window", { sessionStorage });
    try {
      const before = await reload();
      sent.bodies.length = 0;
      sent.answers.push(() => Promise.reject(new TypeError("network")));
      await before.panel.postAddLine("job-qe", "Parking permit", "parking");
      const after = await reload();
      sent.answers.push(receipt(201, { ...item, description: "Parking permit" }));
      await after.panel.postAddLine("job-qe", "Parking permit", "parking");
      expect(sent.bodies.map(body => body.commandId)).toEqual([sent.bodies[0]!.commandId, sent.bodies[0]!.commandId]);
      expect(after.lines.unsettledAddLineCommands("job-qe")).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("an attempt still unsettled stays listed (a remounted box lists it again), and settling tells every listener", async () => {
    const sessionStorage = memoryStorage();
    const listeners = new Set<() => void>();
    vi.stubGlobal("window", { sessionStorage, addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn), dispatchEvent: () => { listeners.forEach(fn => fn()); return true; } });
    try {
      const { lines, panel } = await reload();
      sent.bodies.length = 0;
      sent.answers.push(receipt(502, {}), receipt(502, {}));
      const typed = await panel.postAddLine("job-qe", "Fit a tap");
      expect(ids(lines.unsettledAddLineCommands("job-qe"))).toEqual([typed.unsettled!.commandId]);
      expect((await panel.sendAddLine("job-qe", typed.unsettled!)).unsettled?.commandId).toBe(typed.unsettled!.commandId);
      expect(ids(lines.unsettledAddLineCommands("job-qe"))).toEqual([typed.unsettled!.commandId]); // same list after a remount
      let told = 0;
      listeners.add(() => { told++; });
      sent.answers.push(receipt(409, { code: "QUOTE_NOT_EDITABLE" }));
      await panel.sendAddLine("job-qe", typed.unsettled!);
      expect(told).toBe(1);
      expect(lines.unsettledAddLineCommands("job-qe")).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("sign-in, access and not-found refusals keep the attempt for Retry, since it says nothing about an earlier send", async () => {
    vi.stubGlobal("window", { sessionStorage: memoryStorage() });
    try {
      const { lines, panel } = await reload();
      sent.answers.push(receipt(502, {}), receipt(401, { code: "UNAUTHENTICATED" }), receipt(404, { code: "NOT_FOUND" }),
        receipt(403, { code: "FORBIDDEN" }));
      const typed = await panel.postAddLine("job-auth", "Fit a tap");
      for (let i = 0; i < 3; i++) expect((await panel.sendAddLine("job-auth", typed.unsettled!)).unsettled?.commandId).toBe(typed.unsettled!.commandId);
      expect(ids(lines.unsettledAddLineCommands("job-auth"))).toEqual([typed.unsettled!.commandId]);
    } finally { vi.unstubAllGlobals(); }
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
      expect(lines.unsettledAddLineCommands("job-qe")).toEqual([]);
      expect(sessionStorage.getItem(lines.ADD_LINE_UNSETTLED_STORE)).toBeNull();
      sessionStorage.setItem(lines.ADD_LINE_UNSETTLED_STORE, "{broken");
      expect((await reload()).lines.unsettledAddLineCommands("job-qe")).toEqual([]);
      vi.stubGlobal("window", { get sessionStorage(): Storage { throw new Error("blocked"); } });
      const blocked = (await reload()).lines;
      const command = blocked.pendingAddLineCommand("job-qe", "Fit a tap", "tap");
      expect(blocked.pendingAddLineCommand("job-qe", "Fit a tap", "tap")).toEqual(command);
      expect(blocked.pendingAddLineCommand("job-qe", "Fit a tap").commandId).not.toBe(command.commandId);
    } finally { vi.unstubAllGlobals(); }
  });

  it("the box lists unsettled adds only after a successful read of the latest quote load", async () => {
    // There is no DOM harness in this package, so pin the wiring: the box waits for linesLoaded, which only the
    // latest successful load sets, and the quote is ready only from the latest load.
    const { readFile } = await import("node:fs/promises");
    const editor = await readFile("app/ui/quote-editor.tsx", "utf8");
    const panel = await readFile("app/ui/v2-quote-add-line-panel.tsx", "utf8");
    expect(editor).toContain("<V2QuoteAddLine jobId={jobId} ready={linesLoaded} onAdded=");
    expect(panel).toMatch(/useEffect\(\(\) => \{\n\s+if \(!ready\) return;/u);
    const load = editor.slice(editor.indexOf("async function loadQuote()"), editor.indexOf("void loadQuote();"));
    expect(load).not.toMatch(/currentJob\(\)\)/u); // every check in the load is that it is the latest
    expect(load.match(/setLinesLoaded\(true\)/gu)).toHaveLength(2);
    expect(load.slice(load.indexOf("catch"))).not.toContain("setLinesLoaded");
    expect(editor).toContain("onAdd={async prompt=>{/* QE-01: no add before the saved quote has loaded, so an unsettled add is never sent twice. */if(!linesLoaded)return");
  });
});

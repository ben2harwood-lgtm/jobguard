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
    expect(addLineProblemText(undefined)).toBe("We could not confirm the line was added. Try again: the same line will not be added twice.");
  });

  it("retries an unconfirmed add with the same command id, and only a settled answer starts a new one", async () => {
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

// QE-01: a lost answer followed by a reload must not add the line twice. The unsettled command id is kept in this
// tab's session storage, so the first retry after the reload sends the same id and the server replays it.
describe("QE-01: an unconfirmed add survives a reload", () => {
  function memoryStorage() {
    const values = new Map<string, string>();
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); }, clear: () => values.clear(), key: () => null, get length() { return values.size; } } as Storage;
  }
  const reloadModule = async () => { vi.resetModules(); return await import("./v2-quote-add-line.js"); };

  it("reuses the saved command id after a reload, and forgets it once the answer is settled", async () => {
    const sessionStorage = memoryStorage();
    vi.stubGlobal("window", { sessionStorage });
    try {
      const before = await reloadModule();
      const first = before.pendingAddLineCommand("job-qe", "Skip or waste removal", "waste");
      const after = await reloadModule(); // the page reloaded: the in-memory map is gone
      expect(after.pendingAddLineCommand("job-qe", " Skip or waste removal ", "waste")).toEqual(first);
      expect(after.pendingAddLineCommand("job-qe", "Skip or waste removal").commandId).not.toBe(first.commandId); // another prompt
      expect(after.pendingAddLineCommand("job-other", "Skip or waste removal", "waste").commandId).not.toBe(first.commandId);
      after.settleAddLineCommand("job-qe", "Skip or waste removal", "waste");
      const settled = await reloadModule();
      expect(settled.pendingAddLineCommand("job-qe", "Skip or waste removal", "waste").commandId).not.toBe(first.commandId);
    } finally { vi.unstubAllGlobals(); }
  });

  it("ignores a saved entry that is not exactly this line's command, and works when storage is unreadable", async () => {
    const sessionStorage = memoryStorage();
    vi.stubGlobal("window", { sessionStorage });
    try {
      const module = await reloadModule();
      const key = JSON.stringify(["job-qe", "Fit a tap", null]);
      sessionStorage.setItem(module.ADD_LINE_UNSETTLED_STORE, JSON.stringify({ [key]: { version: "v2-quote-add-line.v1", commandId: "not-a-uuid", description: "Fit a tap" } }));
      expect(module.pendingAddLineCommand("job-qe", "Fit a tap").commandId).toMatch(/^[0-9a-f-]{36}$/u);
      sessionStorage.setItem(module.ADD_LINE_UNSETTLED_STORE, "{broken");
      expect((await reloadModule()).pendingAddLineCommand("job-qe", "Fit a tap").commandId).toMatch(/^[0-9a-f-]{36}$/u);
      vi.stubGlobal("window", { get sessionStorage(): Storage { throw new Error("blocked"); } });
      const blocked = await reloadModule();
      const command = blocked.pendingAddLineCommand("job-qe", "Fit a tap");
      expect(blocked.pendingAddLineCommand("job-qe", "Fit a tap")).toEqual(command);
    } finally { vi.unstubAllGlobals(); }
  });
});

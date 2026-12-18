import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { mergeRates, nextRateCommand, panelAfter, penceToPounds, poundsToPence, rateReceipt, RateRow, ratesAnswer } from "./crew-cost-rates";

describe("Q129 crew day rates", () => {
  it("reads pounds to whole pence exactly and refuses anything it would have to guess or round", () => {
    expect(["180", "180.5", "180.50", "£180.05", " 0 "].map(poundsToPence)).toEqual([18000, 18050, 18050, 18005, 0]);
    expect(["", "180.505", "-1", "1,800", "abc", "100000.01"].map(poundsToPence)).toEqual([null, null, null, null, null, null]);
    expect([penceToPounds(18005), penceToPounds(0)]).toEqual(["£180.05", "£0.00"]);
  });
  it("tells two people with the same name apart by trade and phone, in the row and the input's label", () => {
    vi.stubGlobal("React", React);
    const row = (detail: string) => renderToStaticMarkup(<RateRow crewId="c" name="Alex" detail={detail} rate={undefined} saved={() => {}}/>);
    const [tiler, sparky] = [row("Tiler · 07700 900123"), row("Electrician · 07700 900456")];
    expect(tiler).toContain("Day rate (£, ex-VAT) for Alex, Tiler · 07700 900123");
    expect(sparky).toContain("Day rate (£, ex-VAT) for Alex, Electrician · 07700 900456");
    expect(tiler).not.toBe(sparky);
    vi.unstubAllGlobals();
  });
  it("Codex round 4: only a readable receipt for this rate at the figure sent clears the draft", () => {
    const rate = { crewId: "c", revision: 2, dayRatePence: 18050 };
    expect(rateReceipt(rate, "c", 18050)).toEqual(rate);
    for (const data of [null, {}, { ...rate, crewId: "d" }, { ...rate, dayRatePence: 18000 }, { ...rate, revision: 0 }, { ...rate, revision: "2" }]) {
      expect(rateReceipt(data, "c", 18050)).toBeNull();
    }
  });
  it("Codex round 4: rates read for another session, or after signing out, are never shown", () => {
    const rates = [{ crewId: "c", revision: 1, dayRatePence: 18000 }];
    expect(ratesAnswer(200, { rates, session: "a" }, null)).toEqual({ rates, session: "a" });
    expect(ratesAnswer(200, { rates, session: "a" }, "a")).toEqual({ rates, session: "a" });
    expect(ratesAnswer(200, { rates, session: "b" }, "a")).toBe("switched");
    for (const status of [401, 403, 404]) {
      expect(ratesAnswer(status, { code: "UNAUTHENTICATED" }, "a")).toBe("switched");
      expect(ratesAnswer(status, { code: "FORBIDDEN" }, null)).toBe("hidden");
    }
    expect(ratesAnswer(503, null, "a")).toBe("failed");
    expect(ratesAnswer(200, { rates }, null)).toBe("failed");
  });
  it("Codex round 5: a newer revision from another window is never replaced silently, and a retry resends its exact command", () => {
    const id = vi.fn(() => "new-id");
    // Started editing at revision 1; another window saved revision 2: nothing is sent, the builder is told.
    expect(nextRateCommand(null, 20000, 1, 2, id)).toEqual({ changed: 2 });
    // The next press is against revision 2.
    expect(nextRateCommand(null, 20000, 2, 2, id)).toEqual({ send: { pence: 20000, commandId: "new-id", expectedRevision: 2 } });
    // A kept command (lost answer) is resent unchanged, even after a refresh moved the shown revision on.
    const kept = { pence: 20000, commandId: "kept", expectedRevision: 1 };
    expect(nextRateCommand(kept, 20000, 1, 2, id)).toEqual({ send: kept });
    // A different figure is a new command.
    expect(nextRateCommand(kept, 21000, 2, 2, id)).toEqual({ send: { pence: 21000, commandId: "new-id", expectedRevision: 2 } });
  });
  it("Codex round 5: an older read finishing after a save never puts back the older rate", () => {
    const saved = mergeRates(null, [{ crewId: "c", revision: 2, dayRatePence: 20000 }]);
    const late = mergeRates(saved, [{ crewId: "c", revision: 1, dayRatePence: 18000 }, { crewId: "d", revision: 1, dayRatePence: 15000 }]);
    expect(late.get("c")).toEqual({ crewId: "c", revision: 2, dayRatePence: 20000 });
    expect(late.get("d")?.dayRatePence).toBe(15000);
  });
  it("Codex round 5: rates stay hidden while a return to the tab can't be checked, and a failed first read can be retried", () => {
    expect(panelAfter("failed", false)).toBe("unchecked");
    expect(panelAfter("failed", true)).toBe("failed");
    expect(panelAfter("switched", false)).toBe("switched");
    expect(panelAfter("hidden", true)).toBe("hidden");
    expect(panelAfter({ rates: [], session: "a" }, false)).toBe("ready");
  });
});

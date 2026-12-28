import { describe, expect, it } from "vitest";
import { CaptureFixtureError, mentionedAmounts, parseCaptureFixture } from "./capture-fixture-parser.js";
import { readSpokenJob } from "./context-reader.js";

// H1 SQ-04: a long run of digits and commas at the 50,000-character cap took ~6 s in each reader, because two money
// patterns retried the run from every digit. A run is now tried from its first digit only.
describe("H1 SQ-04 long digit runs", () => {
  const shapes = ["1,", "1.", "1, ", "£1,"].map(unit => `Fit door £100, ${unit.repeat(25_000)}`.slice(0, 50_000));

  it.each(shapes.map(text => [JSON.stringify(text.slice(15, 21)), text]))("reads %s at the cap in well under the old time", (_name, text) => {
    // The old quadratic read took about 6 s every time. A busy shared runner can add a spike to one timing, so each read
    // gets up to three tries and the best one is checked: a real regression is slow on all three.
    for (const read of [() => parseCaptureFixture("sq04", text), () => readSpokenJob("sq04", text)]) {
      let best = Infinity;
      for (let attempt = 0; attempt < 3 && best >= 2_500; attempt++) {
        const started = performance.now();
        try { read(); } catch (error) { if (!(error instanceof CaptureFixtureError)) throw error; /* a refusal is fine; the time is what is checked */ }
        best = Math.min(best, performance.now() - started);
      }
      expect(best).toBeLessThan(2_500);
    }
  });

  it.each([",,", "..", ".,", ",.", ",...,,"])("refuses digit runs containing %s in both readers", separator => {
    const unit = "1" + separator;
    const long = unit.repeat(Math.floor(49_999 / unit.length)).padEnd(50_000, "1");
    for (const text of [`Fit door 12${separator}34 pounds`, long]) {
      for (const read of [parseCaptureFixture, readSpokenJob]) {
        const started = performance.now();
        expect(() => read("sq04", text)).toThrowError(new CaptureFixtureError("INVALID_FIXTURE_SOURCE"));
        expect(performance.now() - started).toBeLessThan(2_500);
      }
    }
  });

  it("finds the same money mentions as before around commas and full stops", () => {
    const found = (text: string) => mentionedAmounts(text).map(amount => [amount.text, amount.index]);
    expect(found("Fix the gate,50 pounds")).toContainEqual(["50 pounds", 13]);
    expect(found("Fix the gate 1,250 pounds")).toContainEqual(["1,250 pounds", 13]);
    expect(found("Fix the gate 1.5 pounds")).toContainEqual(["1.5 pounds", 13]);
    expect(found("Fix the gate 1,1,1,1 quid")).toContainEqual(["1,1,1,1 quid", 13]);
  });
});

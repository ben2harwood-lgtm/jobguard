import { expect, it } from "vitest";
import { SAID_WORDS_LIMIT, saidDescription } from "./job-variations";

// Q144 DF-13: dictated words fill the 500-character description and say when it shows only their start.
it("short words become the description whole, with spaces tidied", () => {
 expect(saidDescription("  Customer wants the   landing skirting too  ")).toEqual({ description: "Customer wants the landing skirting too", shortened: false });
 expect(saidDescription("   ")).toEqual({ description: "", shortened: false });
});

it("long words fill the description up to a word end and are marked shortened", () => {
 const words = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
 const filled = saidDescription(words);
 expect(filled.shortened).toBe(true);
 expect(filled.description.length).toBeLessThanOrEqual(500);
 expect(words.startsWith(filled.description)).toBe(true);
 expect(words[filled.description.length]).toBe(" ");
});

it("one unbroken run is cut at 500 rather than left over the box's limit", () => {
 const filled = saidDescription("x".repeat(900));
 expect(filled).toEqual({ description: "x".repeat(500), shortened: true });
});

it("the cap matches the API's", () => { expect(SAID_WORDS_LIMIT).toBe(50_000); });

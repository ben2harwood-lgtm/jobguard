import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { extractCaptureFixture } from "../capture.js";

// XM-4 (8 Dec 2026 cross-model stress test): prices for options the customer hasn't chosen between are never saved as
// fixed prices. Every option's price stays open and is asked about; no option is picked.
const prices = (text: string) => [parseCaptureFixture("s", text).lines.map(line => line.unitPricePence.value),
  readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)];
const questions = (text: string) => [...parseCaptureFixture("s", text).questions.map(question => question.question.value),
  ...readSpokenJob("s", text).questions.map(question => question.text)];
const asks = (text: string) => questions(text).some(question => /one of the options/u.test(question));

describe("XM-4 undecided options stay open", () => {
  it.each([
    ["either … or … with both priced", "Worktop fitting, either the laminate at three hundred pounds or the quartz template and fit at eight hundred and fifty pounds, they haven't said. Sink cut-out and fitting, sixty five pounds.", [30000, 85000], 6500],
    ["a bare second option", "Curtain pole, thirty pounds or forty with the bracket kit, she'll choose. Hang three shelves at twelve pounds each.", [3000], null],
    ["a weekday or weekend price", "Fix the leaking stopcock, ninety five pounds weekday or one ninety weekend, they haven't decided which day.", [9500], null],
    ["might go for the cheaper one", "Shower screen, supply and fit, five hundred and ninety-nine pounds ninety-nine. Towel rail three hundred and twenty pounds, but they might go for the cheaper one at two seventy.", [32000], null],
    ["options named in the sentence before", "Either gas hob or induction, they'll pick. Gas hob install one hundred and ten pounds, induction needs a new cable so a hundred and seventy five pounds all in. Extractor fitting eighty pounds.", [11000, 17500], 8000],
  ] as const)("%s", (_name, text, held, kept) => {
    for (const read of prices(text)) {
      for (const value of held) expect(read).not.toContain(value);
      if (kept !== null) expect(read).toContain(kept);
    }
    expect(asks(text)).toBe(true);
  });

  it.each([
    ["another job's options after it", "Skim the lounge ceiling for two hundred and sixty pounds, the hall ceiling either full skim at one ninety pounds or just patch at seventy-five pounds, he'll decide.", 26000],
    ["an unsure correction", "Hang five internal doors at eighty-five pounds each, or was it six, I'll check, and new skirting through the hall, two hundred and sixty pounds.", 26000],
    ["give or take", "en suite wall tiling around about seven hundred pounds give or take and the shower tray fit two hundred and twenty five pounds", 22500],
    ["a count with or", "patch the ceiling in the box room thirty five pounds an hour probably four or five hours and board the garage wall seven hundred and eighty pounds", 78000],
    ["options priced in their own sentence", "Window cill replace, either stone at two hundred and fifty or wood at one hundred and twenty, up to her. Paint the front door, forty five pounds, fit new letterbox, thirty pounds.", 4500],
  ] as const)("%s keeps the firm price", (_name, text, kept) => {
    for (const read of prices(text)) expect(read).toContain(kept);
  });

  it("a long note's question stays inside the 500-character cap", async () => {
    const text = `${"Strip out the old bathroom suite and the tiles behind the bath and the boxing round the pipes ".repeat(3)}either nine hundred and ninety nine thousand nine hundred and ninety nine pounds and ninety nine pence or eight hundred and eighty eight thousand pounds, they'll pick.`;
    expect(questions(text).every(question => question.length <= 500)).toBe(true);
    await expect(extractCaptureFixture("00000000-0000-4000-8000-000000000001", text, "xm-4")).resolves.toBeDefined();
  });
});

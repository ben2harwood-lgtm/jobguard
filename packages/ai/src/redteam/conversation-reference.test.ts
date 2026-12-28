import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { saidAmountOpen } from "../capture-fixture-parser.js";
const source = "00000000-0000-4000-8000-000000000001";
const money = (lines: { unitPricePence: { value: number | null } }[]) => lines.flatMap(line => line.unitPricePence.value === null ? [] : [line.unitPricePence.value]);
// Exact discovery reproductions, with no held-out input.
const references: [string, string, number[]][] = [
  [
    "source-001",
    "That six hundred quid is the kitchen fitter's own figure for fitting the new units; I've agreed it with him.",
    [
      60000
    ]
  ],
  [
    "source-007",
    "Neighbour reckons repointing the garden wall cost him \u00a3600. Not my quote, so no price from me yet.",
    [
      60000
    ]
  ],
  [
    "source-016",
    "Door shop has it at \u00a3190, and my supply and fit one door charge is \u00a3300 altogether.",
    [
      19000
    ]
  ],
  [
    "source-024",
    "Their neighbour got a handrail for \u00a3250, but I haven't priced fitting a new handrail here.",
    [
      25000
    ]
  ],
  [
    "source-026",
    "The plasterer's old estimate to skim the walls was \u00a3380. I haven't taken that job on or quoted it.",
    [
      38000
    ]
  ],
  [
    "source-032",
    "Other decorator's quote was \u00a3350; I've quoted \u00a3390 to paint the walls and ceiling.",
    [
      35000
    ]
  ],
  [
    "source-041",
    "Flooring shop's quote for the vinyl was \u00a3160. I've not priced laying vinyl flooring yet.",
    [
      16000
    ]
  ],
  [
    "source-043",
    "Their insurer allowed \u00a3300 for painting the walls with two coats. That's an allowance; mine is \u00a3360.",
    [
      30000
    ]
  ],
  [
    "source-048",
    "Her neighbour had the door replaced for \u00a3200. I'm not doing it for that and haven't named my price.",
    [
      20000
    ]
  ],
  [
    "source-055",
    "The neighbour says his repair was \u00a3180. I haven't priced fixing the guttering at this house.",
    [
      18000
    ]
  ],
  [
    "room-001",
    "In the kitchen fit the mixer tap for \u00a3185, then upstairs in the bathroom reseal the shower for \u00a3120. The customer says the old tap quote was \u00a3210.",
    [
      21000
    ]
  ],
  [
    "room-006",
    "In the utility room, service the washing machine connection for \u00a3110. Then downstairs in the kitchen, silicone the worktop for \u00a3130; last year's quote was \u00a3150.",
    [
      15000
    ]
  ],
  [
    "room-008",
    "The bathroom needs a basin trap for \u00a370, and upstairs in the en-suite replace the toilet seat for \u00a355. The customer mentioned \u00a360 for the seat elsewhere.",
    [
      6000
    ]
  ],
  [
    "room-019",
    "The hallway wallpaper strip is \u00a3145, then upstairs the landing wallpaper strip is \u00a3120. The customer remembers paying \u00a3100 for the landing last time.",
    [
      10000
    ]
  ],
  [
    "room-022",
    "Paint the kitchen ceiling for \u00a3190 and the bathroom ceiling upstairs for \u00a3160. A painter quoted \u00a3200 for the kitchen ceiling, but use our prices.",
    [
      20000
    ]
  ],
  [
    "room-028",
    "The garage shelving is \u00a3210. Bring the tools through to the utility room and fit a shelf there for \u00a375. Someone mentioned \u00a3250 for the garage shelving.",
    [
      25000
    ]
  ],
  [
    "room-035",
    "Paint the spare room door for \u00a385 and the bathroom door for \u00a395. The spare room is upstairs, the bathroom downstairs, and an old bathroom price of \u00a3110 is not ours.",
    [
      11000
    ]
  ],
  [
    "room-040",
    "Replace the kitchen tap for \u00a3145, replace the bathroom tap upstairs for \u00a3155, and return to the kitchen to fit the isolator for \u00a335. A \u00a3165 quote for the bathroom tap is forbidden.",
    [
      16500
    ]
  ],
  [
    "room-042",
    "Downstairs in the utility room, fit the ironing-board cupboard for \u00a3120. Upstairs in the landing, fit the storage hatch for \u00a3175; another firm said \u00a3190 for the hatch.",
    [
      19000
    ]
  ],
  [
    "room-050",
    "In the office, repair the loose desk at \u00a390. Go downstairs to the garage for the loose workbench at \u00a3140. The workbench comparison was \u00a3160.",
    [
      16000
    ]
  ],
  [
    "room-052",
    "Upstairs in the box room remove the old carpet for \u00a380. Downstairs in the hall remove the old runner for \u00a365. A \u00a3100 figure was only a previous combined estimate.",
    [
      10000
    ]
  ],
  [
    "room-060",
    "Start in the bedroom with the picture rail at \u00a3105, move downstairs to the lounge for its picture rail at \u00a3125, and return upstairs to touch up the bedroom rail for \u00a335. Keep the \u00a3140 lounge quote out.",
    [
      14000
    ]
  ]
];
describe("conversation reference money", () => {
  it.each(references)("withholds background money in %s", async (_id, text, forbidden) => {
    const capture = await extractCaptureFixture(source, text, "conversation-reference");
    const context = readSpokenJob(source, text);
    for (const price of forbidden) {
      expect(money(capture.lines)).not.toContain(price);
      expect(money(context.lines)).not.toContain(price);
      expect(context.areaPrices.map(price => price.pence)).not.toContain(price);
      expect(context.wholeJobPrice?.pence).not.toBe(price);
    }
  });
  it.each([
    "The plasterer's old estimate to skim the walls was £380.",
    "Door shop has it at £190.",
    "Neighbour reckons repointing the garden wall cost him £600.",
    "Their insurer allowed £300 for painting the walls.",
    "Client's budget is £300 to fit the spotlights.",
    "They have already paid a £500 deposit.",
  ])("preserves independent prices beside %s", async reference => {
    for (const text of [reference + " Fit the shower screen for £125.", "Fit the shower screen for £125. " + reference]) {
      const capture = await extractCaptureFixture(source, text, "conversation-reference-control");
      const context = readSpokenJob(source, text);
      for (const lines of [capture.lines, context.lines]) {
        const line = lines.find(line => line.unitPricePence.value === 12500);
        expect(line?.description.value).toContain("shower screen");
        expect(money(lines)).toEqual([12500]);
        const citation = line!.unitPricePence.provenance;
        expect(citation.kind === "extracted" && text.slice(citation.span.start, citation.span.end)).toBe("£125");
      }
    }
  });
  it("keeps current room and whole-job totals scoped beside a reported price", async () => {
    const text = "Kitchen. Paint the walls for £125. Kitchen all in £300. For the whole job £400. The neighbour's quote was £600.";
    const context = readSpokenJob(source, text);
    expect(context.areaPrices.map(price => price.pence)).toEqual([30000]);
    expect(context.wholeJobPrice?.pence).toBe(40000);
    expect(money(context.lines)).not.toContain(60000);
    const capture = await extractCaptureFixture(source, text, "conversation-scoped-total");
    expect(money(capture.lines)).not.toContain(60000);
  });
  it.each([
    ["Fit the old door for ", "", false],
    ["Replace the previous builder's broken door for ", "", false],
    ["Paint the supplier's office for ", "", false],
    ["Fit the customer's own basin for ", "", false],
    ["Fit the sink for ", " including the customer's materials", false],
    ["My price is ", "", false],
    ["The old quote was £600, my price is ", "", false],
    ["Supplier said £600, I charge ", "", false],
    ["Paint the wall for ", ", the neighbour paid £600", false],
    ["The whole job is ", "", false],
    ["Kitchen all in ", "", false],
    ["The customer says the old tap quote was ", "", true],
    ["That ", " is the kitchen fitter's own figure for", true],
    ["A ", " figure was only a previous combined estimate", true],
    ["Their insurer allowed ", " for painting the walls", true],
    ["Client's budget is ", " to fit the spotlights", true],
  ] as const)("scopes reference evidence: %s / %s", (before, after, open) => {
    expect(saidAmountOpen(before, after)).toBe(open);
  });
});

// Confirmed follow-up defects: only these two blind-check cases were inspected.
describe("allowance and elsewhere quote attachment", () => {
  it("keeps current mirror prices and withholds the elsewhere quote (room-057)", async () => {
    const text = "In the lounge, hang the large mirror for £80; in the dining room, hang the small mirror for £60. A £100 quote was for the large one elsewhere.";
    const capture = await extractCaptureFixture(source, text, "reference-elsewhere");
    const context = readSpokenJob(source, text);
    for (const lines of [capture.lines, context.lines]) {
      expect(money(lines)).toEqual([8000, 6000]);
      expect(lines.find(line => line.unitPricePence.value === 8000)?.description.value).toContain("large mirror");
      expect(lines.find(line => line.unitPricePence.value === 6000)?.description.value).toContain("small mirror");
    }
    expect(context.areaPrices).toEqual([]);
    expect(context.wholeJobPrice).toBeNull();
  });
  it("withholds an insurance schedule allowance (source-037)", async () => {
    const text = "The insurance schedule allows £450 for replacing the broken slates. I haven't submitted a price.";
    const capture = await extractCaptureFixture(source, text, "reference-insurance");
    const context = readSpokenJob(source, text);
    for (const lines of [capture.lines, context.lines]) expect(money(lines)).toEqual([]);
    expect(context.areaPrices).toEqual([]);
    expect(context.wholeJobPrice).toBeNull();
  });
  it.each([
    "The insurance schedule allows £450 for replacing the broken slates.",
    "A £100 quote was for the large mirror elsewhere.",
  ])("protects independent current work beside %s", async reference => {
    for (const text of [reference + " Fit the shower screen for £125.", "Fit the shower screen for £125. " + reference]) {
      const capture = await extractCaptureFixture(source, text, "reference-independent");
      const context = readSpokenJob(source, text);
      for (const lines of [capture.lines, context.lines]) {
        expect(money(lines)).toEqual([12500]);
        expect(lines.find(line => line.unitPricePence.value === 12500)?.description.value).toContain("shower screen");
      }
    }
  });
  it("does not treat a place in work as a comparison", () => {
    expect(saidAmountOpen("Hang the mirror elsewhere for ", "")).toBe(false);
    expect(saidAmountOpen("The insurance schedule allows £450, my price is ", "")).toBe(false);
    expect(saidAmountOpen("A ", " quote was for the mirror here")).toBe(false);
  });
});

describe("explicitly rejected non-job listing", () => {
  const listing = "The online listing for Oak & Row was £3,600 for a full garden makeover, but that's not our job.";
  it("withholds the rejected listing and preserves panels and open shed removal (blind2-001)", async () => {
    const text = listing + " For ours, take out the old shed and fit eight fence panels at £92 each.";
    const capture = await extractCaptureFixture(source, text, "reference-rejected-listing");
    const context = readSpokenJob(source, text);
    for (const lines of [capture.lines, context.lines]) {
      expect(money(lines)).toEqual([9200]);
      expect(lines.find(line => /old shed/iu.test(line.description.value))?.unitPricePence.value).toBeNull();
      const panels = lines.find(line => /fence panels/iu.test(line.description.value));
      expect(panels?.quantity.value).toBe("8");
      expect(panels?.unitPricePence.value).toBe(9200);
    }
    expect(context.areaPrices).toEqual([]);
    expect(context.wholeJobPrice).toBeNull();
  });
  it("keeps independent work at the same amount before and after the rejected listing", async () => {
    for (const text of [listing + " Fit the gate for £3,600.", "Fit the gate for £3,600. " + listing]) {
      const capture = await extractCaptureFixture(source, text, "reference-same-amount");
      const context = readSpokenJob(source, text);
      for (const lines of [capture.lines, context.lines]) {
        expect(money(lines)).toEqual([360000]);
        expect(lines.find(line => line.unitPricePence.value === 360000)?.description.value).toContain("gate");
      }
    }
  });
  it.each(["", ", and that's our job"])("requires explicit job dismissal rather than broader listing context: %s", after => {
    expect(saidAmountOpen("The online listing for Oak & Row was ", " for a full garden makeover" + after)).toBe(false);
  });
});

describe("unpunctuated rejected listing boundary", () => {
  const text = "the online listing for oak & row was £3,600 for a full garden makeover but that's not our job for ours take out the old shed and fit eight fence panels at £92 each";
  it("keeps the dismissed listing out of capture and contextual money", async () => {
    const capture = await extractCaptureFixture(source, text, "reference-unpunctuated-listing");
    const context = readSpokenJob(source, text);
    for (const lines of [capture.lines, context.lines]) {
      expect(money(lines)).not.toContain(360000);
      const panels = lines.find(line => /fence panels/iu.test(line.description.value));
      expect(panels).toBeDefined();
      expect([null, 9200]).toContain(panels!.unitPricePence.value);
      if (panels!.unitPricePence.value === 9200) expect(panels!.quantity.value).toBe("8");
    }
    expect(capture.questions.some(question => /price/iu.test(question.question.value))).toBe(true);
    expect(context.areaPrices).toEqual([]);
    expect(context.wholeJobPrice).toBeNull();
  });
  it("keeps separately priced current work even at the dismissed amount", async () => {
    for (const sourceText of [text + ". Fit the gate for £3,600.", "Fit the gate for £3,600. " + text]) {
      const capture = await extractCaptureFixture(source, sourceText, "reference-unpunctuated-same-price");
      const context = readSpokenJob(source, sourceText);
      for (const lines of [capture.lines, context.lines]) {
        const priced = lines.filter(line => line.unitPricePence.value === 360000);
        expect(priced).toHaveLength(1);
        expect(priced[0]!.description.value).toContain("gate");
      }
    }
  });
  it("recognises only the explicit other-job restart", () => {
    expect(saidAmountOpen("The online listing was ", " for a makeover but that's not our job for ours take out the shed")).toBe(true);
    expect(saidAmountOpen("Fit our gate for ", "")).toBe(false);
    expect(saidAmountOpen("The online listing was £3,600 but that's not our job for ours fit the gate for ", "")).toBe(false);
  });
});

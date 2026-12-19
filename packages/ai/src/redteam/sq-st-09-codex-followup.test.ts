import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// SQ-ST-09 desktop Codex review (7639680993): each reader on its own keeps the right rows open and asks "each or for all".
const readers = (text: string) => {
  const capture = parseCaptureFixture("s", text), reader = readSpokenJob("s", text);
  return [
    { name: "capture", prices: capture.lines.map(line => line.unitPricePence.value), questions: capture.questions.map(question => question.question.value) },
    { name: "reader", prices: reader.lines.map(line => line.unitPricePence.value), questions: reader.questions.map(question => question.text) },
  ];
};
const eachOrAll = /each or for (?:all|both)/u;

describe("SQ-ST-09 Codex follow-up", () => {
  it.each([
    ["SQ-20: a digit count before a shelf width", "Fit 3 600mm shelves for £120", [null]],
    ["SQ-20: all-in-one describes the units", "three all-in-one units for £300", [null]],
    ["SQ-20: all-in-one after a fitting verb", "Fit three all-in-one units for £300", [null]],
    ["P1-1: a count before a size in words", "Fit three two-gang sockets for £60", [null]],
    ["P1-2: 'all three' that counts something else", "Fit six sockets across all three bedrooms for £60", [null]],
    ["P1-3: a recapped price", "Put £112 on hanging two mirrors. The wall is solid.", [null]],
    ["P2-4: a count said before the line in its sentence", "Three bedrooms, skim the ceilings for £260. Paint the hall for £100.", [null, 10000]],
    // Codex round 3 (7642477122) P1-1 to P1-5.
    ["round 3 P1-1: 'all three' placing the same count", "Fit three sockets across all three bedrooms for £60.", [null]],
    ["round 3 P1-2: a count before a size in millimetres", "Fit three 600mm radiators for £120.", [null]],
    ["round 3 P1-2: a count before a size in amps", "Fit three 13 amp sockets for £60.", [null]],
    ["round 3 P1-3: the price said first", "I'd charge £95 to fit the two doors.", [null]],
    ["round 3 P1-4: 'different' describing the counted work", "Fit the three different blinds for £120.", [null]],
    ["round 3 P1-4: 'separate' describing the counted work", "Fit the three separate blinds for £120.", [null]],
    ["round 3 P1-5: a digit count in an all-capitals note", "FIT THE 3 SOCKETS FOR £60.", [null]],
  ] as const)("%s stays open and is asked in each reader", (_name, text, prices) => {
    for (const read of readers(text)) {
      expect(read.prices, read.name).toEqual(prices);
      expect(read.questions.some(question => eachOrAll.test(question) || /is the price each or for all/u.test(question)), `${read.name} asks`).toBe(true);
    }
  });

  it.each([
    ["SQ-20: a separate all-in price for the units", "Fit three all-in-one units, all-in £300.", 30000],
    ["SQ-20: an explicit price per unit", "Fit three all-in-one units for £300 each.", 30000],
    ["'all three' for the counted work itself", "Fit all three doors, £300.", 30000],
    ["P2-5: 'all in' said after the price", "I can fit three blinds for £120 all in.", 12000],
    ["one item with a size in words", "Fit a two-gang socket for £60.", 6000],
    ["round 3: one item with a size in millimetres", "Fit one 600mm radiator for £120.", 12000],
    ["round 3: the price said first for one item", "I'd charge £95 to fit the door.", 9500],
    ["round 3: a model name in capitals", "Fix the CAT 6 patch lead for £40.", 4000],
  ] as const)("keeps the price: %s", (_name, text, pence) => {
    for (const read of readers(text)) {
      expect(read.prices, read.name).toEqual([pence]);
      expect(read.questions.some(question => eachOrAll.test(question) || /is the price each or for all/u.test(question)), `${read.name} asks`).toBe(false);
    }
  });
});

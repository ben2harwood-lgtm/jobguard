import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { agreedLine, checkedTag, checkerLabel, checkerOption, checkerRefused, selfCheckNote, fixedTag, personName, samePerson, snagDue, snagOwnerLine, snagPeople,
  snagProblemText } from "./v2-snag-register-label";

const jordan = { kind: "crew" as const, crewId: "j", name: "Jordan", trade: "joiner" };
const sam = { kind: "crew" as const, crewId: "s", name: "Sam", trade: "decorator" };

describe("V2-G1 snag register wording", () => {
  it("renders the mock's card lines", () => {
    const snag = { owner: { name: "Jordan" }, assigneeLabel: "Old label", dueOn: "2026-12-04",
      events: [{ sequence: 1, kind: "fixed" as const }, { sequence: 2, kind: "checked" as const }], people: { 1: jordan, 2: sam } };
    const { fixer, checker } = snagPeople(snag);
    expect(renderToStaticMarkup(<p>{snagOwnerLine(snag)} | {fixedTag(fixer)} | {checkedTag(checker)}</p>))
      .toBe("<p>Owner: Jordan · due 4 Dec | Fixed: Jordan | Checked: Sam · second person</p>");
    expect(checkerOption("Jordan", true)).toBe("Jordan · fixed this snag");
    expect(checkerOption("Sam", false)).toBe("Sam · second person");
    expect(agreedLine("visit agreed with Alex")).toBe("Agreed to leave open at handover: visit agreed with Alex");
  });
  it("falls back to main's label, no owner, no date and unrecorded people", () => {
    expect(snagOwnerLine({ owner: null, assigneeLabel: "Dave (sparky)", dueOn: null })).toBe("Owner: Dave (sparky)");
    expect(snagOwnerLine({ owner: null, assigneeLabel: null, dueOn: null })).toBe("Owner: not set");
    expect(snagDue(null)).toBeNull();
    const { fixer, checker } = snagPeople({ events: [{ sequence: 1, kind: "fixed" }], people: {} });
    expect([fixedTag(fixer), checkedTag(checker)]).toEqual(["Fixed: person not recorded", "Checked: No"]);
    expect(personName({ kind: "builder" })).toBe("The builder");
  });
  it("a reopen clears the fixed and checked people", () => {
    const { fixer, checker } = snagPeople({ events: [{ sequence: 1, kind: "fixed" }, { sequence: 2, kind: "checked" }, { sequence: 3, kind: "reopened" }],
      people: { 1: jordan, 2: sam } });
    expect([fixer, checker]).toEqual([null, null]);
  });
  it("compares people as the database does", () => {
    expect(samePerson(jordan, { ...jordan })).toBe(true);
    expect(samePerson(jordan, sam)).toBe(false);
    expect(samePerson({ kind: "builder" }, { kind: "builder" })).toBe(true);
    expect(samePerson({ kind: "unknown" }, { kind: "unknown" })).toBe(false);
    expect(samePerson(null, jordan)).toBe(false);
    // The database (SN-01) refuses only a crew member checking their own fix. The screen is stricter: the builder may
    // check the builder's own fix only when the firm has no crew ({ alone: true }); by default it is refused.
    expect(checkerRefused(jordan, { ...jordan })).toBe(true);
    expect(checkerRefused(jordan, sam)).toBe(false);
    // G1 walk ruling (28 Dec): a firm with crew keeps the second-person rule for the builder too; only a firm
    // with no one else (no crew) may check its own fix, and the record says so.
    expect(checkerRefused({ kind: "builder" }, { kind: "builder" })).toBe(true);
    expect(checkerRefused({ kind: "builder" }, { kind: "builder" }, { alone: true })).toBe(false);
    expect(checkerRefused(jordan, { ...jordan }, { alone: true })).toBe(true);
    expect(checkerRefused(jordan, { kind: "builder" })).toBe(false);
    expect(checkerRefused(null, jordan)).toBe(false);
    expect(snagProblemText("V2_SNAG_CHECKER_IS_FIXER")).toBe("Choose someone other than the person who fixed it.");
    expect(snagProblemText(undefined)).toBe("Not saved. Try again.");
  });
});

describe("G1 walk: a one-person firm checks its own fix, said plainly", () => {
  const builder = { kind: "builder" as const };
  it("names the same person on the record, never \"second person\"", () => {
    expect(checkedTag(builder, builder)).toBe("Checked: The builder · fixed and checked by the same person");
    expect(checkedTag(builder, builder)).not.toMatch(/second person/u);
    expect(checkedTag(sam, jordan)).toBe("Checked: Sam · second person");
    expect(checkedTag(null, builder)).toBe("Checked: No");
  });
  it("labels the choice for a firm on its own, and keeps the second-person words for a firm with crew", () => {
    expect(checkerLabel({ alone: true })).toBe("Who checked it");
    expect(checkerLabel({ alone: false })).toBe("Checked by a second person");
    expect(checkerOption("The builder", true, { alone: true })).toBe("The builder · checking your own fix");
    expect(checkerOption("The builder", true)).toBe("The builder · fixed this snag");
    expect(selfCheckNote).toBe("With no one else on your crew list, you can check your own fix. It will show as fixed and checked by the same person.");
  });
});

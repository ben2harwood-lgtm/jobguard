import React from "react";
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { StageDraftCard, stageDraftLines } from "./v2-stage-draft";

const draft = { draftNo: 1, amount: "225.00", extras: ["Extend the splashback"], madeAt: "2026-11-27T10:00:00.000Z", withdrawnAt: null };
it("says a stage draft is not an invoice, shows the net amount and its extras, and no VAT figure", () => {
  expect(stageDraftLines("Deposit", draft)).toEqual(["Draft · this is not a VAT invoice · not sent", "Deposit · draft 1", "£225.00 net",
    "Includes extras: Extend the splashback", "VAT and the invoice number are added when it is issued. Issuing comes next."]);
  expect(stageDraftLines("Deposit", { ...draft, extras: [] })[3]).toBe("Includes extras: none");
  const html = renderToStaticMarkup(<StageDraftCard stageLabel="Deposit" draft={draft} busy={false} onWithdraw={() => undefined}/>);
  expect(html).toContain("Withdraw draft");
  expect(html).not.toMatch(/VAT £|Send|Issue invoice|Invoice no/u);
});
it("shows a withdrawn draft as withdrawn, with no button", () => {
  const html = renderToStaticMarkup(<StageDraftCard stageLabel="Deposit" draft={{ ...draft, withdrawnAt: "2026-11-27T11:00:00.000Z" }}
    busy={false} onWithdraw={() => undefined}/>);
  expect(html).toContain("Deposit · draft 1 withdrawn");
  expect(html).not.toContain("<button");
});

it("PILOT-STAGE-ISSUE round 2: an issued draft shows as issued, with no draft wording and no withdraw button", () => {
  const html = renderToStaticMarkup(<StageDraftCard stageLabel="Deposit" draft={draft} busy={false} issued onWithdraw={() => undefined}/>);
  expect(html).toContain("Deposit · draft 1 issued as an invoice");
  expect(html).not.toContain("Issuing comes next");
  expect(html).not.toContain("Withdraw draft");
});

it("outside review: while it isn't yet known whether the draft was issued, Withdraw waits and says why", () => {
  const html = renderToStaticMarkup(<StageDraftCard stageLabel="Deposit" draft={draft} busy={false} checking onWithdraw={() => undefined}/>);
  expect(html).toMatch(/<button type="button" disabled="">Withdraw draft<\/button>/u);
  expect(html).toContain("Checking whether this draft has been issued");
});

// Codex BK4: when the issued check failed, Withdraw stays off and the card says why; it isn't treated as not issued.
it("a draft whose issued check failed can't be withdrawn and says it couldn't check", () => {
  const html = renderToStaticMarkup(<StageDraftCard stageLabel="Deposit" draft={draft} busy={false} unchecked onWithdraw={() => undefined}/>);
  expect(html).toMatch(/<button type="button" disabled="">Withdraw draft<\/button>/u);
  expect(html).toContain("We couldn&#x27;t check whether this draft has been issued, so it can&#x27;t be withdrawn yet.");
});

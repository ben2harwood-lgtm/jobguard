import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { previewCustomerList } from "@jobguard/core";
import { describe, expect, it, vi } from "vitest";
vi.stubGlobal("React", React);
import { addProblemText, afterAdd, endsPage, readPreviewBody, ReadyRow, refusalCode } from "./customer-import-screen";

const read = (text: string) => {
  const preview = previewCustomerList(text, { type: "person" }, { practiceOnly: true });
  if (!preview.ok) throw new Error(preview.problem);
  return preview;
};

describe("Q151 customer import screen", () => {
  it("says a named refusal added nothing, and never claims an unknown answer added nothing", () => {
    expect(addProblemText("CUSTOMER_IMPORT_SAME_CUSTOMER")).toContain("say which are new customers");
    expect(addProblemText("FORBIDDEN")).toContain("Only the firm’s builder");
    expect(addProblemText("CUSTOMER_IMPORT_SESSION_CHANGED")).toContain("signed in as someone else");
    // #1374 desktop Codex at 4e3217d5: a firm switch can't be retried from this page (it keeps its old binding), so the
    // page drops its list and offers only a reload.
    expect(addProblemText("CUSTOMER_IMPORT_SESSION_CHANGED")).toContain("Reload this page");
    expect(endsPage("CUSTOMER_IMPORT_SESSION_CHANGED")).toBe(true);
    expect(endsPage("CUSTOMER_IMPORT_SAME_CUSTOMER")).toBe(false);
    expect(addProblemText(undefined)).toContain("never added twice");
    expect(addProblemText("SOMETHING_ELSE")).not.toContain("Nothing was added");
  });

  // #1374 desktop Codex at 41fe1587 (7639960871) P2-4, P2-5, P3-8.
  it("keeps the list when a 200 answer can't be read, ends the page on a sign-out, and asks for a fresh read on a possible match", () => {
    expect(readPreviewBody({})).toBeNull();
    expect(readPreviewBody(null)).toBeNull();
    expect(readPreviewBody({ preview: { ok: true } })).toBeNull();
    expect(readPreviewBody({ preview: { ok: false, problem: "made_up" } })).toBeNull();
    const good = read("Name\nOnly One");
    expect(readPreviewBody({ preview: good })).toEqual(good);
    expect(readPreviewBody({ preview: { ok: false, problem: "empty" } })).toEqual({ ok: false, problem: "empty" });
    expect(refusalCode(401, {})).toBe("UNAUTHENTICATED");
    expect(refusalCode(401, { code: "UNAUTHENTICATED" })).toBe("UNAUTHENTICATED");
    expect(refusalCode(409, { code: "CUSTOMER_IMPORT_SAME_CUSTOMER" })).toBe("CUSTOMER_IMPORT_SAME_CUSTOMER");
    expect(refusalCode(500, { code: 7 })).toBeUndefined();
    expect(endsPage("UNAUTHENTICATED")).toBe(true);
    expect(addProblemText("UNAUTHENTICATED")).toContain("signed out, so nothing was added");
    expect(addProblemText("CUSTOMER_IMPORT_SAME_CUSTOMER")).toContain("Press Show what Complete Works reads again");
    expect(addProblemText("CUSTOMER_IMPORT_SAME_CUSTOMER")).not.toContain("has been read again");
  });

  // #1374 desktop Codex at aa3234aa (7638456956) P2-5: the builder sees every value before it is saved.
  it("shows the flat, the kind of customer, the phone and the email of every row it will add", () => {
    const [row] = read("Name,Type,Phone,Email,Flat,Address,Town,Postcode\nLee Lettings,landlord,07700 900123,lee@example.invalid,Flat 2,12 High Street,Leeds,LS1 4AB").rows;
    if (row?.status !== "ready") throw new Error("not ready");
    const html = renderToStaticMarkup(<ul><ReadyRow row={row}/></ul>);
    expect(html).toContain("Lee Lettings");
    expect(html).toContain("A landlord or agent");
    expect(html).toContain("Flat 2, 12 High Street, Leeds, LS1 4AB");
    expect(html).toContain("07700 900123 · lee@example.invalid");
  });

  // P2-6: adding the readable rows keeps the rest, with their reasons, until the builder deals with them.
  it("keeps open rows and unticked possible matches after a partial add", () => {
    const preview = read("Name,Address,Town,Postcode\nAdded One,1 Rd,Leeds,LS1 4AB\nNo Town,1 Rd,,LS1 4AB\nAdded Two,2 Rd,Leeds,LS1 4AB");
    expect(preview.rows.map(row => row.status)).toEqual(["ready", "open", "ready"]);
    const rest = afterAdd(preview, new Set([preview.rows[0]!.line]));
    expect(rest?.rows.map(row => row.line)).toEqual([preview.rows[1]!.line, preview.rows[2]!.line]);
    expect(rest?.rows[0]).toMatchObject({ status: "open", reasons: [expect.stringContaining("no town")] });
    const one = read("Name\nOnly One");
    expect(afterAdd(one, new Set([one.rows[0]!.line]))).toBeNull();
  });
});

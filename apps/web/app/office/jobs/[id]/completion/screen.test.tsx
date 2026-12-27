import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { sendObservation } from "../../../../contractor/jobs/[id]/completion-observations/completion-observations";
import { Completion, nameOf, picked, words, type Evidence } from "./screen";

vi.stubGlobal("React", React);
const answer = async (status: number, body: object) => words(await sendObservation("/x", {} as never, vi.fn(async () => Response.json(body, { status })) as unknown as typeof fetch));

describe("what a finishing photo or note shows", () => {
  it("says what recording does and doesn't do", () => {
    const html = renderToStaticMarkup(<Completion jobId="j"/>);
    expect(html).toContain("What does this photo show?");
    expect(html).toContain("sign the work off");
  });
  it("works positions out from the selection, never from typing", () => {
    expect(picked("new vent ", 3, 9)).toEqual({ start: 4, end: 8, quote: "vent" });
    expect(picked("new vent", 3, 4)).toBeNull();
  });
  it("tells two photos apart", () => {
    const one = { mediaKind: "completion_photo", capturedAt: null } as Evidence, two = { ...one };
    expect(nameOf([one, two], two)).toBe("Photo 2, time not recorded");
  });
  it("shows UK time in summer as well as winter", () => {
    const july = { mediaKind: "completion_photo", capturedAt: "2026-07-04T05:00:00Z" } as Evidence;
    expect(nameOf([july], july)).toBe("Photo 1, 4 July at 06:00");
  });
  it("keeps every answer plain", async () => {
    expect(await answer(201, { observationId: "00000000-0000-4000-8000-000000000001" })).toBe("Saved.");
    expect(await answer(503, {})).toContain("couldn't tell");
    expect(await answer(404, { code: "NOT_FOUND" })).toBe("You can't record this on this job.");
    expect(await answer(401, { code: "UNAUTHENTICATED" })).toContain("Sign in");
    expect(await answer(409, { code: "JOB_NOT_LIVE" })).toContain("closed");
    expect(await answer(403, { code: "MODE_FORBIDDEN" })).toContain("practice");
    expect(await answer(409, { code: "PROMPT_SOURCE_INVALID" })).toBe("That wasn't accepted. Check the words or tag you picked.");
  });
});

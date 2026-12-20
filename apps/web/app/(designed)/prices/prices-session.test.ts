import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }), usePathname: () => "/prices", useSearchParams: () => new URLSearchParams() }));
import { isSession } from "./prices-screen";

// H1 PB-02: the session check's answer is the session alone, with no rates, and the screen accepts exactly that.
describe("H1 PB-02 session check answer", () => {
  it("accepts the small answer and refuses anything without a session", () => {
    expect(isSession({ session: "binding", canEdit: true })).toBe(true);
    expect(isSession({ session: "binding", canEdit: false, rates: [] })).toBe(true);
    for (const answer of [null, {}, { rates: [] }, { session: 1, canEdit: true }, { session: "binding" }]) expect(isSession(answer)).toBe(false);
  });
});

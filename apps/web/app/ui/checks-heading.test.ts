import { expect, it } from "vitest";
import { checksHeading } from "./jobguard-app";

// CW-01 (UX-1, 18 Dec walk): "One thing to check" sat above six questions.
it("counts the draft's questions in its heading", () => {
  expect(checksHeading(0)).toBeNull();
  expect(checksHeading(1)).toBe("One thing to check");
  expect(checksHeading(6)).toBe("6 things to check");
});

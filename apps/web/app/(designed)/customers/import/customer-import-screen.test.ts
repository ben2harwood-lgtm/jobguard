import { describe, expect, it } from "vitest";
import { addProblemText } from "./customer-import-screen";

describe("Q151 customer import screen", () => {
  it("says a named refusal added nothing, and never claims an unknown answer added nothing", () => {
    expect(addProblemText("CUSTOMER_IMPORT_SAME_CUSTOMER")).toContain("say which are new customers");
    expect(addProblemText("FORBIDDEN")).toContain("Only the firm’s builder");
    expect(addProblemText(undefined)).toContain("never added twice");
    expect(addProblemText("SOMETHING_ELSE")).not.toContain("Nothing was added");
  });
});

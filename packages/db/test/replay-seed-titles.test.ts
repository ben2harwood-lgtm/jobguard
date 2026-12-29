import { expect, it } from "vitest";
import { replaySeedTitles } from "./replay-seed-titles.js";

it("credits a plain seed test", () => {
  expect(replaySeedTitles('test("replay", async () => {})')).toContain("replay");
});

for (const flag of ["skip", "todo", "only"]) {
  it(`rejects test.${flag}`, () => {
    expect(replaySeedTitles(`test.${flag}("replay", () => {})`)).not.toContain("replay");
  });

  it.each(["true", '"reason"', "1"])(`rejects ${flag}: %s`, value => {
    expect(replaySeedTitles(`test("replay", { ${flag}: ${value} }, () => {})`)).not.toContain("replay");
  });
}

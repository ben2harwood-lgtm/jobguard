import { expect, it } from "vitest";
import { recipientProblem } from "./quote-editor";

// Outside review A9.8: malformed domains get the same plain warning as "not an email".
it("accepts ordinary addresses and refuses malformed domains", () => {
  for (const ok of ["sam@example.com", "sam.o'neill+quotes@mail.example.co.uk", "a@b-c.io", ""]) expect(recipientProblem(ok)).toBeNull();
  for (const bad of ["not an email", "sam@example..com", "sam@-example.com", "sam@example-.com", "sam@example", "sam@.example.com", "sam@example.com."])
    expect(recipientProblem(bad)).toMatch(/isn't an email address/u);
});

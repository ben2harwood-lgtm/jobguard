import { describe, expect, it } from "vitest";
import { crewAvailabilityV1, crewAway } from "./v2-crew-availability-repository.js";
import { CREW_IMPORT_MAX_ROWS, crewImportBinding, importRowId, parseCrewImport, parseWorkingDays } from "./v2-crew-import.js";

describe("V2-DF-3 working days", () => {
  it("reads common ways of writing them, and leaves anything else unclear", () => {
    expect(parseWorkingDays("Mon-Fri")).toEqual([1, 2, 3, 4, 5]);
    expect(parseWorkingDays("mon - fri")).toEqual([1, 2, 3, 4, 5]);
    expect(parseWorkingDays("Tue to Sat")).toEqual([2, 3, 4, 5, 6]);
    expect(parseWorkingDays("Mon, Wed and Fri")).toEqual([1, 3, 5]);
    expect(parseWorkingDays("Thurs/Tues")).toEqual([2, 4]);
    expect(parseWorkingDays("weekdays")).toEqual([1, 2, 3, 4, 5]);
    expect(parseWorkingDays("Every day")).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(parseWorkingDays("  ")).toBeNull();
    for (const unclear of ["Fri-Mon", "most days", "Mon-Fri except bank holidays", "M-F", "5"]) {
      expect(parseWorkingDays(unclear)).toBeUndefined();
    }
  });

  it("accepts only real calendar days off", () => {
    const command = { version: "crew-availability.v1", commandId: "11111111-1111-4111-8111-111111111111",
      crewId: "11111111-1111-4111-8111-111111111111", expectedRevision: 0, workingDays: [1] };
    expect(crewAvailabilityV1.safeParse({ ...command, daysOff: ["2028-02-29"] }).success).toBe(true);
    for (const day of ["2027-02-29", "2027-02-30", "2027-02-32", "2027-13-01", "27-01-01"]) {
      expect(crewAvailabilityV1.safeParse({ ...command, daysOff: [day] }).success).toBe(false);
    }
  });

  it("says why someone is away, and never guesses when nothing is set", () => {
    const set = { workingDays: [1, 2, 3, 4, 5], daysOff: ["2027-01-05"] };
    expect(crewAway(set, "2027-01-04")).toBeNull(); // Monday
    expect(crewAway(set, "2027-01-05")).toBe("day_off"); // a listed Tuesday off
    expect(crewAway(set, "2027-01-09")).toBe("not_working_day"); // Saturday
    expect(crewAway({ workingDays: [], daysOff: [] }, "2027-01-04")).toBe("not_working_day");
    expect(crewAway(null, "2027-01-09")).toBeNull();
    expect(crewAway(set, "not a date")).toBeNull();
  });
});

describe("V2-DF-3 crew import parser", () => {
  it("reads a CSV with a header, in any column order, and a tab-separated paste without one", () => {
    const csv = "Phone,Name,Trade,Email,Working days\n07700 900123,\"Fictional, Sam\",Tiler,sam@crew.invalid,Mon-Fri\n";
    expect(parseCrewImport(csv)).toEqual([{ line: 2, status: "ready", displayName: "Fictional, Sam", trade: "Tiler",
      phone: "07700900123", email: "sam@crew.invalid", workingDays: [1, 2, 3, 4, 5],
      text: "07700 900123,\"Fictional, Sam\",Tiler,sam@crew.invalid,Mon-Fri" }]);
    const paste = "Jo Fictional\tPlumber\t01632 960001\t\t\nAl Fictional\tSparky\t020 7946 0001\t\tweekdays";
    expect(parseCrewImport(paste).map(row => row.status === "ready" && [row.displayName, row.phone, row.email, row.workingDays]))
      .toEqual([["Jo Fictional", "01632960001", null, null], ["Al Fictional", "02079460001", null, [1, 2, 3, 4, 5]]]);
  });

  it("leaves unreadable rows open with their reason and line, and never saves part of one", () => {
    const text = ["Sam,Tiler,07911 123456", ",Tiler,07700900111", "Sam,,07700900112", "Sam,Tiler,07700900113,sam@gmail.com",
      "Sam,Tiler,07700900114,,most days", "Sam,Tiler,07700900115,,Mon,extra", "Jo,Tiler,07700900116",
      "Al,Joiner,07700 900116", "\"Unclosed,Tiler,07700900117"].join("\n");
    const rows = parseCrewImport(text);
    expect(rows.map(row => row.status === "open" ? row.reason : row.status)).toEqual(["phone", "name", "trade", "email",
      "working_days", "columns", "ready", "repeated_phone", "columns"]);
    expect(rows[0]).toEqual({ line: 1, status: "open", reason: "phone", text: "Sam,Tiler,07911 123456" });
  });

  it("refuses a header without name, trade and phone, and a paste over the row limit", () => {
    expect(parseCrewImport("Name,Phone\nSam,07700900123").map(row => row.status === "open" && row.reason)).toEqual(["columns"]);
    const many = Array.from({ length: CREW_IMPORT_MAX_ROWS + 1 }, (_, i) => `P${i},Tiler,07700900${String(i % 1000).padStart(3, "0")}`);
    expect(() => parseCrewImport(many.join("\n"))).toThrow("CREW_IMPORT_TOO_MANY_ROWS");
    expect(parseCrewImport(many.slice(1).join("\n"))).toHaveLength(CREW_IMPORT_MAX_ROWS);
  });

  it("keeps a quoted cell with a line break as one open record, and never imports a fragment of it", () => {
    const text = "Name,Trade,Phone\n\"Sam\nFictional\",Tiler,07700900120\nJo Fictional,Plumber,07700900121\n" +
      "Al Fictional,\"Joiner\r\nand fixer\",07700900122";
    const rows = parseCrewImport(text);
    expect(rows.map(row => [row.line, row.status === "open" ? row.reason : row.status]))
      .toEqual([[2, "line_break"], [4, "ready"], [5, "line_break"]]);
    expect(rows.filter(row => row.status === "ready").map(row => row.status === "ready" && row.displayName))
      .toEqual(["Jo Fictional"]);
    // A tab-separated paste has no quoting, so a quote there never joins lines.
    expect(parseCrewImport("\"Sam\tTiler\t07700900123\nJo\tPlumber\t07700900124").map(row => row.status))
      .toEqual(["ready", "ready"]);
  });

  it("leaves every row open when two headings name one field, rather than guess which is meant", () => {
    const rows = parseCrewImport("Name,Trade,Phone,Mobile\nSam Fictional,Tiler,07700900125,07700900126\n" +
      "Jo Fictional,Plumber,07700900127,");
    expect(rows.map(row => row.status === "open" && row.reason)).toEqual(["repeated_column", "repeated_column"]);
    expect(parseCrewImport("Name,Trade,Phone,Notes\nSam Fictional,Tiler,07700900125,x")[0]?.status).toBe("ready");
  });

  it("binds the whole paste, including open rows and whitespace, under a firm-specific id", () => {
    const command = { version: "crew-import.v1" as const, commandId: "11111111-1111-4111-8111-111111111111",
      text: "Sam,Tiler,07700900123\nJo,Joiner,invalid" };
    const first = crewImportBinding("firm-a", command);
    expect(crewImportBinding("firm-a", { ...command })).toEqual(first);
    expect(crewImportBinding("firm-b", command).id).not.toBe(first.id);
    for (const text of [command.text + "\nAl,Tiler,07700900124", command.text.split("\n")[0]!,
      command.text.replace("invalid", "unknown"), command.text + " "]) {
      const retry = crewImportBinding("firm-a", { ...command, text });
      expect(retry.id).toBe(first.id);
      expect(retry.digest).not.toBe(first.digest);
    }
  });

  it("gives each row of one import a stable id of its own", () => {
    const command = "11111111-1111-4111-8111-111111111111";
    expect(importRowId(command, 2, "crew")).toBe(importRowId(command, 2, "crew"));
    expect(new Set([importRowId(command, 2, "crew"), importRowId(command, 3, "crew"), importRowId(command, 2, "contact"),
      importRowId("22222222-1111-4111-8111-111111111111", 2, "crew")]).size).toBe(4);
    expect(importRowId(command, 2, "crew")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/u);
  });
});

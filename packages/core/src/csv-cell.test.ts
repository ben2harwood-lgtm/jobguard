import { describe, expect, it } from "vitest";
import { billingCsvCell, csvCell, restoreCsvCell } from "./csv-cell.js";

describe("spreadsheet text boundary", () => {
  for (const whitespace of ["", "\t", " ", "\r", " \t\r  ", "\n", " \n", "\r\n", "\u000b", "\f", "\u0000", "\u0001", "\u001f", "\u007f", " \n\t\u001f "]) {
    it.each(["=", "+", "-", "@"])('neutralises %s after ' + JSON.stringify(whitespace), starter => {
      const source = `${whitespace}${starter}SUM(1,2) "label"\nnext line`;
      expect(csvCell(source)).toBe(`"'${source.replaceAll('"', '""')}"`);
      expect(restoreCsvCell(`'${source}`)).toBe(source);
    });
  }
  it("keeps negative numeric columns numeric, but protects numeric-looking text", () => {
    expect(csvCell(-150)).toBe('"-150"');
    expect(csvCell(-1.25)).toBe('"-1.25"');
    expect(csvCell("-150")).toBe('"\'-150"');
    expect(csvCell(0)).toBe('"0"');
  });
  it("prefixes any cell that starts with a control character, and leaves later ones alone", () => {
    for (const lead of ["\n", "\u000b", "\f", "\u0001", "\u001f", "\u007f"]) expect(csvCell(`${lead}label`)).toBe(`"'${lead}label"`);
    expect(csvCell("label\n=SUM(1)")).toBe('"label\n=SUM(1)"');
    expect(csvCell("\u00a0=SUM(1)")).toBe('"\u00a0=SUM(1)"');
  });
  it.each(["plain", "room = 1", "'", "'=SUM(1,2)", "''", "\tlabel", "\rlabel", "\nlabel", "\n=SUM(1)", "\u0001x", "\u007f-"])("round trips %s", source => {
    const cell = csvCell(source);
    expect(restoreCsvCell(cell.slice(1, -1).replaceAll('""', '"'))).toBe(source);
  });
});

// Faithful evaluation of 2353_cb_csv_cell_space_formula.sql's SQL expression:
// '"' || replace(CASE WHEN left(v,1)=ANY(ARRAY['=','+','-','@',chr(39)]) OR ascii(left(v,1)) BETWEEN 1 AND 31
// OR ascii(left(v,1))=127 OR v ~ '^[chr(1)-chr(32)chr(127)]+[=+@-]' THEN chr(39)||v ELSE v END, '"', '""') || '"'.
// No trimming occurs. PostgreSQL text never holds chr(0), so it is not a parity case.
describe("DB-checked billing CSV parity", () => {
  it.each(["=SUM(1)", " =SUM(1)", "\t=SUM(1)", "\r=SUM(1)", "-5", "'x", "Paint walls", 'Paint "walls"',
    "+SUM(1)", "@SUM(1)", " +SUM(1)", " -SUM(1)", " @SUM(1)", " \t =SUM(1)", "  plain", " - list item",
    "\n=SUM(1)", " \n=SUM(1)", "\r\n+SUM(1)", "\u000b@SUM(1)", "\f-1", "\u0001=1", "\u001f =1", "\u007f=1", " \u007f=1",
    "\nlabel", "\u0001", "label\n=1", "\u00a0=SUM(1)", "", " "])('matches the 2353 SQL expression for %j', value => {
    const sqlLeft = Array.from(value).slice(0, 1).join("");
    const ascii = sqlLeft ? sqlLeft.codePointAt(0)! : 0;
    const sqlCase = ["=", "+", "-", "@", String.fromCharCode(39)].includes(sqlLeft) || (ascii >= 1 && ascii <= 31) || ascii === 127
      || new RegExp(`^[${String.fromCharCode(1)}-${String.fromCharCode(32)}${String.fromCharCode(127)}]+[=+@-]`, "u").test(value)
      ? String.fromCharCode(39) + value : value;
    const sqlResult = '"' + sqlCase.split('"').join('""') + '"';
    expect(billingCsvCell(value)).toBe(sqlResult);
  });
  it("2353: a space-prefixed formula is protected in billing exports, the same as every other CSV", () => {
    expect(billingCsvCell(" =SUM(1)")).toBe('"\' =SUM(1)"');
    expect(csvCell(" =SUM(1)")).toBe('"\' =SUM(1)"');
    expect(billingCsvCell(-5)).toBe('"\'-5"');
    expect(csvCell(-5)).toBe('"-5"');
  });
});

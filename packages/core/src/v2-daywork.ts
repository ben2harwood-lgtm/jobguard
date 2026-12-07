// V2-F7 (Q125): a daywork sheet. One day's hours and materials on a live job, priced to the penny with the same
// line arithmetic as an extra. Each saved version becomes the next revision of one priced extra, whose content hash is
// the sheet version's own hash, so a customer approving that exact revision approves that exact sheet version.
import { z } from "zod";
import { money } from "./money.js";
import { calculateNetLine, parseQuantity } from "./quantity.js";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).refine(value => !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value, "Invalid date");
// Hours to the quarter-minute is more than a sheet needs; two places keeps "7.5" and "0.25" and refuses "7.333".
const hours = z.string().regex(/^(?:0|[1-9]\d?)(?:\.\d{1,2})?$/u, "Hours are a number like 7.5")
  .refine(value => Number(value) > 0 && Number(value) <= 24, "Hours are more than 0 and at most 24");
const quantity = z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.\d{1,3})?$/u, "Quantity is a number like 2 or 1.5")
  .refine(value => Number(value) > 0, "Quantity is more than 0");
const pence = (max: number) => z.number().int().min(0).max(max);

export const dayworkLabourV1 = z.object({
  who: z.string().trim().min(1).max(80),
  hours,
  ratePence: pence(100_000_00),
}).strict();
export const dayworkMaterialV1 = z.object({
  description: z.string().trim().min(1).max(200),
  quantity,
  unit: z.string().trim().min(1).max(20),
  unitPricePence: pence(10_000_000_00),
}).strict();
export const dayworkSheetV1 = z.object({
  workDate: isoDate,
  labour: z.array(dayworkLabourV1).max(30),
  materials: z.array(dayworkMaterialV1).max(50),
  note: z.string().trim().max(500).optional(),
}).strict().refine(sheet => sheet.labour.length + sheet.materials.length > 0, "A daywork sheet needs at least one line");
export type DayworkSheet = z.infer<typeof dayworkSheetV1>;

export type PricedDaywork = Readonly<{
  workDate: string;
  labour: ReadonlyArray<z.infer<typeof dayworkLabourV1> & { pence: number }>;
  materials: ReadonlyArray<z.infer<typeof dayworkMaterialV1> & { pence: number }>;
  note: string | null;
  labourPence: number;
  materialsPence: number;
  totalPence: number;
}>;

/** Each line is quantity × rate, rounded half-even to the penny (calculateNetLine, as an extra is); totals are exact sums. */
export function priceDaywork(raw: unknown): PricedDaywork {
  const sheet = dayworkSheetV1.parse(raw);
  const line = (q: string, rate: number) => calculateNetLine(parseQuantity(q), money(rate)).pence;
  const labour = sheet.labour.map(entry => ({ ...entry, pence: line(entry.hours, entry.ratePence) }));
  const materials = sheet.materials.map(entry => ({ ...entry, pence: line(entry.quantity, entry.unitPricePence) }));
  const sum = (lines: ReadonlyArray<{ pence: number }>) => lines.reduce((total, entry) => total + BigInt(entry.pence), 0n);
  const labourPence = sum(labour), materialsPence = sum(materials), totalPence = labourPence + materialsPence;
  if (totalPence > 1_000_000_000_000n) throw new RangeError("A daywork sheet is at most £10,000,000,000");
  return Object.freeze({ workDate: sheet.workDate, labour, materials, note: sheet.note || null,
    labourPence: Number(labourPence), materialsPence: Number(materialsPence), totalPence: Number(totalPence) });
}

/** What a customer approves, hashed by the caller (sha256): the sheet, its version and every priced line, in a fixed order. */
export function dayworkCanonical(sheetId: string, version: number, priced: PricedDaywork): string {
  return JSON.stringify({
    kind: "v2-daywork-sheet.v1", sheetId, version, workDate: priced.workDate,
    labour: priced.labour.map(entry => [entry.who, entry.hours, entry.ratePence, entry.pence]),
    materials: priced.materials.map(entry => [entry.description, entry.quantity, entry.unit, entry.unitPricePence, entry.pence]),
    note: priced.note, labourPence: priced.labourPence, materialsPence: priced.materialsPence, totalPence: priced.totalPence,
  });
}

const pounds = (value: number) => `£${(BigInt(value) / 100n).toLocaleString("en-GB")}.${String(BigInt(value) % 100n).padStart(2, "0")}`;

/** What the customer reads on the extra: the day, the version and the totals. */
export function dayworkDescription(version: number, priced: PricedDaywork): string {
  const hoursTotal = priced.labour.reduce((total, entry) => total + BigInt(Math.round(Number(entry.hours) * 100)), 0n);
  const shownHours = `${hoursTotal / 100n}${hoursTotal % 100n ? `.${String(hoursTotal % 100n).padStart(2, "0").replace(/0$/u, "")}` : ""}`;
  return `Daywork ${priced.workDate}, sheet version ${version}: labour ${shownHours} h ${pounds(priced.labourPence)}, `
    + `materials ${pounds(priced.materialsPence)}, total ${pounds(priced.totalPence)}`;
}

export const dayworkCommandV1 = z.discriminatedUnion("action", [
  z.object({ version: z.literal("v2-daywork-command.v1"), action: z.literal("create"), commandId: z.guid(), sheet: z.unknown() }).strict(),
  z.object({ version: z.literal("v2-daywork-command.v1"), action: z.literal("revise"), commandId: z.guid(), sheetId: z.guid(),
    expectedVersion: z.number().int().positive(), sheet: z.unknown() }).strict(),
]);
export type DayworkCommand = z.infer<typeof dayworkCommandV1>;

/** What the customer reads for each priced daywork extra: every line of the exact sheet version that approval binds. */
export const customerDayworkViewV1 = z.object({
  version: z.literal("v2-customer-daywork.v1"),
  jobId: z.guid(),
  sheets: z.array(z.object({
    variationId: z.guid(), revision: z.number().int().positive(), hash: z.string().regex(/^[0-9a-f]{64}$/u),
    sheetVersion: z.number().int().positive(), workDate: isoDate,
    labour: z.array(dayworkLabourV1.extend({ pence: pence(1_000_000_000_000) })),
    materials: z.array(dayworkMaterialV1.extend({ pence: pence(1_000_000_000_000) })),
    note: z.string().nullable(), labourPence: pence(1_000_000_000_000), materialsPence: pence(1_000_000_000_000),
    totalPence: pence(1_000_000_000_000),
  })),
});
export type CustomerDayworkView = z.infer<typeof customerDayworkViewV1>;

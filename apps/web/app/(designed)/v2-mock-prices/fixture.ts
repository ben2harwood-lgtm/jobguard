// Q92-UI step 1: fictional rates only. Nothing here is a business record, a real price or proof.
export const practice = "Practice sandbox — synthetic data; nothing is sent or charged";
export const firm = "Rowan Building (fictional)";

/** The same closed trade list as price-book.v1 (#1129), in the order the screen groups them. */
export const trades = ["Strip-out", "Carpentry", "Kitchen fitting", "Plumbing", "Electrics", "Plastering", "Tiling",
  "Flooring", "Decorating", "Roofing", "Brickwork", "Groundworks", "Other"] as const;
export type Trade = (typeof trades)[number];
export type Kind = "labour" | "item" | "material";
export const kindLabel: Record<Kind, string> = { labour: "Labour", item: "Fitted item", material: "Material" };

export type Rate = { id: string; revision: number; kind: Kind; name: string; trade: Trade; unit: string; pence: number; markupPercent: number; retired: boolean; earlier?: readonly string[] };

export const exampleRates: readonly Rate[] = [
  { id: "r1", revision: 1, kind: "labour", name: "Electrician", trade: "Electrics", unit: "day", pence: 24000, markupPercent: 0, retired: false },
  { id: "r2", revision: 2, kind: "item", name: "Double socket", trade: "Electrics", unit: "each", pence: 6500, markupPercent: 0, retired: false, earlier: ["£60.00 each"] },
  { id: "r3", revision: 1, kind: "item", name: "Downlight", trade: "Electrics", unit: "each", pence: 4500, markupPercent: 0, retired: false },
  { id: "r4", revision: 1, kind: "labour", name: "Plumber", trade: "Plumbing", unit: "day", pence: 26000, markupPercent: 0, retired: false },
  { id: "r5", revision: 1, kind: "item", name: "Radiator swap", trade: "Plumbing", unit: "each", pence: 18000, markupPercent: 0, retired: false },
  { id: "r6", revision: 1, kind: "item", name: "Wall tiling", trade: "Tiling", unit: "m2", pence: 5500, markupPercent: 0, retired: false },
  { id: "r7", revision: 1, kind: "material", name: "Wall tile adhesive", trade: "Tiling", unit: "bag", pence: 1800, markupPercent: 20, retired: false },
  { id: "r8", revision: 1, kind: "labour", name: "Decorator", trade: "Decorating", unit: "day", pence: 20000, markupPercent: 0, retired: false },
  { id: "r9", revision: 3, kind: "item", name: "Internal door hang", trade: "Carpentry", unit: "each", pence: 9500, markupPercent: 0, retired: false, earlier: ["£85.00 each", "£90.00 each"] },
  { id: "r10", revision: 2, kind: "labour", name: "Labourer", trade: "Other", unit: "day", pence: 14000, markupPercent: 0, retired: true, earlier: ["£140.00 a day"] },
];

/** Fixed examples of how a quote line gets its price. They show the #1129 rule; the screen does not compute them. */
export const examples: readonly { line: string; trade: Trade; unit: string; result: string; tone: "" | "amber" | "blue" }[] = [
  { line: "Fit six double sockets in the kitchen", trade: "Electrics", unit: "each", tone: "blue", result: "Priced from your prices: Double socket, £65.00 each." },
  { line: "Electrician, two days", trade: "Electrics", unit: "day", tone: "blue", result: "Priced from your prices: Electrician, £240.00 a day." },
  { line: "Bathroom extractor fan, £180 fitted", trade: "Electrics", unit: "each", tone: "", result: "You said £180.00, so your said price is used. Your prices never override what you said." },
  { line: "Tile the splashback", trade: "Tiling", unit: "m2", tone: "amber", result: "Needs a price: none of your Tiling prices has every word of its name in this line. Nothing is guessed." },
  { line: "Double socket and downlight", trade: "Electrics", unit: "each", tone: "amber", result: "Needs a price: two of your prices fit (Double socket, Downlight), so neither is picked." },
];

export const states = ["Example", "Empty", "Problem", "Saving failed"] as const;
export type State = (typeof states)[number];

export function pounds(pence: number): string {
  return `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
/** A material's sell price: cost plus markup, rounded to the penny once (half to even, as #1129 does). */
export function sellPence(rate: Pick<Rate, "pence" | "markupPercent">): number {
  const raw = rate.pence * (100 + rate.markupPercent) / 100;
  const floor = Math.floor(raw), diff = raw - floor;
  if (Math.abs(diff - 0.5) < 1e-9) return floor % 2 === 0 ? floor : floor + 1;
  return Math.round(raw);
}
export function priceText(rate: Rate): string {
  const per = rate.kind === "labour" ? `a ${rate.unit}` : rate.unit === "each" ? "each" : `per ${rate.unit}`;
  if (rate.kind === "material" && rate.markupPercent > 0) return `${pounds(rate.pence)} cost + ${rate.markupPercent}% = ${pounds(sellPence(rate))} ${per}`;
  return `${pounds(rate.pence)} ${per}`;
}

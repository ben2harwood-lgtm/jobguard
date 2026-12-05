export const trades = ["Carpentry", "Decorating", "Plumbing", "Tiling"] as const;
export const units = ["each", "hour", "day", "m", "m²"] as const;

export type Rate = {
  id: number;
  trade: (typeof trades)[number];
  description: string;
  unit: (typeof units)[number];
  pricePence: number;
  retired?: boolean;
};

export const exampleRates: readonly Rate[] = [
  { id: 1, trade: "Carpentry", description: "Hang an internal door", unit: "each", pricePence: 8750 },
  { id: 2, trade: "Carpentry", description: "Fit softwood skirting", unit: "m", pricePence: 1450 },
  { id: 3, trade: "Decorating", description: "Paint walls, two coats", unit: "m²", pricePence: 925 },
  { id: 4, trade: "Decorating", description: "Strip wallpaper", unit: "m²", pricePence: 650, retired: true },
  { id: 5, trade: "Plumbing", description: "Replace a basin tap", unit: "each", pricePence: 6500 },
];

// Synthetic walks from the full-marks plan. A recap or disputed figure is never another job line.
const kitchen = "Kitchen. Fit units for £7000. Tile the floor for £2350.";
const rooms = "Kitchen. Fit units for £2000. Hall. Paint the walls for £370.";
const garden = "Garden. Fix the fence for £430.";
export const fullMarksCases = {
  A: { text: `${kitchen} That's £9350 altogether.`, unclear: `${kitchen} Maybe £9350.`, pence: 935000 },
  B: { text: `${rooms} £2370 together. ${garden}`, unclear: `${rooms} £2370. ${garden}`,
    extra: `${rooms} £2370 extra. ${garden}`, pence: 280000 },
  C: { text: "Bathroom. Fit two taps at £85 each. Replace the cistern for £145.", pence: 31500 },
  D: { text: "Kitchen. Fit three new door handles at £25 each. Now the hall. Skim the ceiling for £200. Back in the kitchen, make that four handles, thirty each. Seal the worktop for £60.", pence: 38000 },
} as const;

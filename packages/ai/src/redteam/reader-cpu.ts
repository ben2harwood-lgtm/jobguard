import { CaptureFixtureError } from "../capture-fixture-parser.js";

// These reads are synchronous. Charge only this thread's work, excluding time
// waiting for a busy runner, and keep the best of three to allow for warm-up.
export function bestReaderCpuMs(read: () => unknown): number {
  let best = Infinity;
  for (let attempt = 0; attempt < 3; attempt++) {
    const start = process.threadCpuUsage();
    try {
      read();
    } catch (error) {
      // Long notes may exceed the structure limits. Other errors must fail the test.
      if (!(error instanceof CaptureFixtureError && error.code === "FIXTURE_STRUCTURE_REQUIRED")) throw error;
    }
    const { user, system } = process.threadCpuUsage(start);
    best = Math.min(best, (user + system) / 1_000);
  }
  return best;
}

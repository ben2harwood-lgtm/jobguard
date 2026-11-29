import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { afterAll, beforeAll, expect } from "vitest";
import type { amounts, readInPart, parseCaptureFixture, plainDraft } from "../capture-fixture-parser.js";
import type { readSpokenJob } from "../context-reader.js";

const baseline = "bb3dd5768de3a314e8a8a9c677b74391ba14463b";
let directory: string;
let oldCapture: typeof parseCaptureFixture;
let oldReader: typeof readSpokenJob;
let oldAmounts: typeof amounts;
let oldReadInPart: typeof readInPart;
let oldDraft: typeof plainDraft;
beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "rt-fix-14-differential-"));
  for (const name of ["capture-fixture-parser", "context-reader", "room-words"]) {
    const source = execFileSync("git", ["show", `${baseline}:packages/ai/src/${name}.ts`], { encoding: "utf8" });
    const compiled = transpileModule(source, { compilerOptions: { target: ScriptTarget.ES2023, module: ModuleKind.ESNext } }).outputText;
    writeFileSync(join(directory, `${name}.mjs`), compiled.replaceAll('"@jobguard/core"', JSON.stringify(import.meta.resolve("@jobguard/core")))
      .replaceAll('./capture-fixture-parser.js', './capture-fixture-parser.mjs').replaceAll('./room-words.js', './room-words.mjs'));
  }
  // Import the separately transpiled historical modules, never the current-source module graph.
  const load = (url: string) => import(/* @vite-ignore */ url) as Promise<Record<string, unknown>>;
  const parser = await load(pathToFileURL(join(directory, "capture-fixture-parser.mjs")).href);
  oldCapture = parser.parseCaptureFixture as typeof parseCaptureFixture;
  oldAmounts = parser.amounts as typeof amounts;
  oldDraft = parser.plainDraft as typeof plainDraft;
  oldReadInPart = parser.readInPart as typeof readInPart;
  oldReader = (await load(pathToFileURL(join(directory, "context-reader.mjs")).href)).readSpokenJob as typeof readSpokenJob;
});
afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

export { oldCapture, oldReader, oldAmounts, oldReadInPart, oldDraft };

export type OracleException = {
  id: string;
  finding: string;
  replacements: [path: (string | number)[], value: unknown][];
};

export const outcome = (read: () => unknown) => {
  try { return { output: read() }; }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    return { error: "code" in error ? error.code : error.message };
  }
};

// A record means the complete bb3dd576 result with only these literal path replacements.
// No repaired implementation, pattern, predicate or output-derived expectation is used.
export function expectHistoricalOutcome(actual: unknown, original: unknown, exception?: OracleException) {
  if (!exception) {
    expect(actual).toStrictEqual(original);
    return;
  }
  expect(actual, `${exception.id} (${exception.finding}): stale exception`).not.toStrictEqual(original);
  const expected = structuredClone(original);
  for (const [path, value] of exception.replacements) {
    let parent = expected as Record<string | number, unknown>;
    for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
    const key = path.at(-1)!;
    expect(Object.hasOwn(parent, key), `${exception.id}: replacement path exists`).toBe(true);
    parent[key] = value;
  }
  expect(actual, `${exception.id} (${exception.finding}): exact approved output`).toStrictEqual(expected);
}

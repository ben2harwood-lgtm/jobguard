import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { draftSaveAndReopen, openNewJob, pinnedFixture } from "./helpers/spoken-quote-journey";

// V2-SQ3 (Q61): real speech in, saved quote out. The built-in Vosk worker hears a synthetic recording through
// Chromium's fake microphone. There is no injected adapter, no transcript rewrite and no fill before "Make my draft".
// The audio source is a recording, not a live microphone; Ben's own phone run stays a separate step.
const wav = "e2e/fixtures/spoken-quote-real.wav";
const wavSha256 = "bcc8e2c69b0d3c3af50044df03a9a363f8afeeeaf7d8bc45c7bdaa419c9e05ce";
const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${resolve(wav)}`];
test.use({ launchOptions: { args } });
test.setTimeout(900_000);
// Pinned from local runs of this recording (fixtures README). Money and quantity words are strict: any drift
// there fails. A description may only differ by a variant named here; anything else fails too, never absorbed.
const DESCRIPTION_VARIANTS = {
  // "remove your kitchen": heard once on #1775 (26 Dec, run 51978716194). Description words only.
  first: ["remove the old kitchen", "removed the old kitchen", "remove your kitchen"],
  // "bathroom fly": heard on the 360px run of #1005 (27 Nov). Only the description words; the money words never vary.
  // "new board": heard on two CI runs of #1217 (5 Dec). The count word "six" and both money phrases are still strict.
  second: ["fit six new doors", "fit six new board"],
  third: ["tile the bathroom floor", "tiled the bathroom floor", "tile the bathroom fly"],
} as const;
const heard = (first: string, second: string, third: string) => `${first} for four hundred pounds ${second} and ${third} for two hundred pounds`;
const accepted = DESCRIPTION_VARIANTS.first.flatMap(first => DESCRIPTION_VARIANTS.second.flatMap(second =>
  DESCRIPTION_VARIANTS.third.map(third => ({ first, second, third, words: heard(first, second, third) }))));

test("a recorded spoken job goes through the real on-device recogniser to a saved quote that reopens unchanged", async ({ page, context }) => {
  pinnedFixture(wav, wavSha256);
  test.info().annotations.push({ type: "audio-source", description: `recording ${wav} sha256 ${wavSha256}; Flite 2.2 slt voice, synthetic` },
    { type: "launch-args", description: args.join(" ") });
  const requests: { url: string; method: string; bytes: number }[] = [];
  context.on("request", request => requests.push({ url: request.url(), method: request.method(), bytes: request.postDataBuffer()?.length ?? 0 }));
  await openNewJob(page);
  expect(await page.evaluate(() => (window as any).__JOBGUARD_SPEECH_ADAPTER__)).toBeUndefined();
  const words = page.getByLabel("Words to review");
  // The fake microphone loops the file from when it opens. If the model came up mid-sentence, the first words are
  // partial; and the small model sometimes mishears a word ("fits six new doors", heard on #1722 and #1619, 25-26 Dec,
  // which the reader does not take as a work row). Either way: cancel and press again, as a builder would, up to three
  // listens. The recognised words are never edited, and the last listen must still be an accepted variant below.
  for (let attempt = 1; ; attempt++) {
    await page.getByRole("button", { name: "Say the work", exact: true }).click();
    await expect(page.getByText("Listening on this device", { exact: true })).toBeVisible({ timeout: 180_000 });
    await expect(words).toHaveValue(/two hundred pounds$/u, { timeout: 120_000 });
    const listened = await words.inputValue();
    if (accepted.some(variant => variant.words === listened) || attempt === 3) break;
    test.info().annotations.push({ type: "listen-again", description: `listen ${attempt}: "${listened}"` });
    await page.getByRole("button", { name: "Cancel dictation", exact: true }).click();
  }
  await page.getByRole("button", { name: "Finish and show my words", exact: true }).click();
  await expect(page.getByRole("button", { name: "Finish and show my words", exact: true })).toHaveCount(0);
  const recognised = await words.inputValue();
  const match = accepted.find(variant => variant.words === recognised);
  expect(match, `recogniser drift: "${recognised}"`).toBeDefined();
  const { first, second, third } = match!;
  await page.getByRole("button", { name: "Use these words", exact: true }).click();
  const capture = await draftSaveAndReopen(page, {
    words: recognised, shot: `SPOKEN-QUOTE-REAL-${test.info().project.name}`,
    rows: [
      { description: first, quantity: "1", unit: "item", price: "400.00" },
      { description: second, quantity: "6", unit: second.replace(/^fit six /u, ""), price: "", fill: "50" },
      { description: third, quantity: "1", unit: "item", price: "200.00" },
    ],
    before: "Total so far £600.00 · incomplete: 1 row needs a price", after: "Total so far £900.00 · complete", net: "£900.00",
  });
  expect(capture.source.kind).toBe("browser_local_transcript");
  // The saved source is the recogniser's words, untouched by the builder before the draft.
  expect(capture.source).toMatchObject({ kind: "browser_local_transcript", text: recognised, audioByteLength: 0,
    acquisition: { processLocally: true, audioUploaded: false, audioStored: false, humanEdited: false } });
  await page.goto(`/jobs/${capture.jobId}/work`);
  await expect(page.getByTestId("capture-method")).toHaveText("On-device dictation · checked by you");
  // Speech assets are bodyless same-origin GETs; nothing else about speech, transcripts or audio leaves the page.
  const speech = requests.filter(r => /speech|transcri|audio/iu.test(r.url));
  expect(speech.some(r => r.url.endsWith("/local-speech/model.part-1"))).toBe(true);
  for (const r of speech) { expect(new URL(r.url).pathname).toMatch(/^\/local-speech\//u); expect(r.method).toBe("GET"); expect(r.bytes).toBe(0); }
  await test.info().attach("spoken-quote-real-evidence", { contentType: "application/json",
    body: JSON.stringify({ wav, wavSha256, args, recognised, jobId: capture.jobId, captureId: capture.captureId }, null, 2) });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { audioFacts } from "./audio-duration";

const fixture = (name: string) => new Uint8Array(readFileSync(join(__dirname, "../../test/fixtures/audio", name)));

it.each([
  ["chrome-mediarecorder-6s.webm", "audio/webm", 6.2],
  ["opus-2_5s.ogg", "audio/ogg", 2.5],
  ["aac-2_5s.m4a", "audio/mp4", 2.5],
  ["aac-fragmented-2_5s.mp4", "audio/mp4", 2.5],
  ["opus-140s-low-bitrate.webm", "audio/webm", 140],
] as const)("reads the length of %s from the audio itself", (name, type, seconds) => {
  const facts = audioFacts(type, fixture(name));
  expect(facts.video).toBe(false);
  expect(facts.seconds).not.toBeNull();
  expect(Math.abs(facts.seconds! - seconds)).toBeLessThan(0.3);
});

it.each([["video-1s.webm", "audio/webm"], ["video-1s.mp4", "audio/mp4"]] as const)("notices the video track in %s", (name, type) => {
  expect(audioFacts(type, fixture(name)).video).toBe(true);
});

it("returns no length for bytes it cannot read, without throwing", () => {
  for (const type of ["audio/webm", "audio/ogg", "audio/mp4"]) {
    expect(audioFacts(type, new Uint8Array(64).fill(255)).seconds).toBeNull();
    expect(audioFacts(type, new Uint8Array(0)).seconds).toBeNull();
  }
  // A truncated real clip still reads up to its last whole cluster, or not at all.
  const cut = fixture("chrome-mediarecorder-6s.webm").subarray(0, 4000);
  const facts = audioFacts("audio/webm", cut);
  expect(facts.seconds === null || facts.seconds < 6.2).toBe(true);
});

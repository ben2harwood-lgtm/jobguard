#!/usr/bin/env node
// JobGuard audio test, step 1 (Mac only, free): speak every case with macOS `say`, mix in synthetic site noise,
// and encode AAC .m4a (audio/mp4, the same type Safari records). Nothing leaves the Mac in this step.
//   node make-audio.mjs [--voice Daniel] [--levels clean,8] [--out audio]
// Levels: "clean" (no noise) or a number = speech-to-noise ratio in dB (8 = busy site, 3 = drill next door).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const voice = arg("voice", "Daniel"), out = join(here, arg("out", "audio")), levels = arg("levels", "clean,8").split(",");
const { cases } = JSON.parse(readFileSync(join(here, "cases.json"), "utf8"));
mkdirSync(out, { recursive: true });
const RATE = 16000;

function readPcm(file) {
  const b = readFileSync(file);
  let at = 12;
  while (at + 8 <= b.length) {
    const id = b.toString("ascii", at, at + 4), size = b.readUInt32LE(at + 4);
    if (id === "data") { const s = new Float32Array(size / 2); for (let i = 0; i < s.length; i++) s[i] = b.readInt16LE(at + 8 + i * 2) / 32768; return s; }
    at += 8 + size + (size % 2);
  }
  throw new Error(`no data chunk in ${file}`);
}
function writeWav(file, s) {
  const b = Buffer.alloc(44 + s.length * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + s.length * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(s.length * 2, 40);
  for (let i = 0; i < s.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s[i] * 32767))), 44 + i * 2);
  writeFileSync(file, b);
}
// A fixed seed per case, so the same noise is made every run.
function rng(seed) { let x = seed >>> 0 || 1; return () => ((x ^= x << 13, x ^= x >>> 17, x ^= x << 5) >>> 0) / 4294967296; }
// Site noise: pink noise (fans, traffic), hammer knocks (sharp decaying bursts) and a drill (buzzy 140-190 Hz, on and off).
function siteNoise(n, seed) {
  const r = rng(seed), s = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const w = r() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    s[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11; b6 = w * 0.115926;
  }
  for (let t = Math.floor(r() * RATE * 0.5); t < n; t += Math.floor(RATE * (0.4 + r() * 0.9))) {
    const len = Math.floor(RATE * 0.06), amp = 0.6 + r() * 0.4;
    for (let k = 0; k < len && t + k < n; k++) s[t + k] += amp * Math.exp(-k / (RATE * 0.008)) * (r() * 2 - 1);
  }
  const f = 140 + r() * 50;
  for (let start = Math.floor(r() * RATE); start < n; start += Math.floor(RATE * (2 + r() * 2))) {
    const len = Math.floor(RATE * (0.8 + r() * 1.2));
    for (let k = 0; k < len && start + k < n; k++) { const ph = ((start + k) * f / RATE) % 1; s[start + k] += 0.35 * (2 * ph - 1) * (0.7 + 0.3 * Math.sin(k / 90)); }
  }
  return s;
}
const rms = s => Math.sqrt(s.reduce((a, v) => a + v * v, 0) / Math.max(1, s.length));

const made = [];
for (const c of cases) {
  const raw = join(out, `${c.id}.raw.wav`);
  if (!existsSync(raw)) execFileSync("say", ["-v", voice, "-o", raw, "--file-format=WAVE", `--data-format=LEI16@${RATE}`, c.said]);
  const speech = readPcm(raw), pad = Math.floor(RATE * 0.6);
  for (const level of levels) {
    const s = new Float32Array(speech.length + 2 * pad);
    s.set(speech, pad);
    if (level !== "clean") {
      const noise = siteNoise(s.length, [...c.id].reduce((a, ch) => a * 31 + ch.charCodeAt(0), 7) + Number(level));
      const gain = rms(speech) / (rms(noise) * Math.pow(10, Number(level) / 20));
      for (let i = 0; i < s.length; i++) s[i] += noise[i] * gain;
    }
    const peak = s.reduce((a, v) => Math.max(a, Math.abs(v)), 0);
    if (peak > 0.98) for (let i = 0; i < s.length; i++) s[i] *= 0.98 / peak;
    const wav = join(out, `${c.id}.${level}.wav`), m4a = join(out, `${c.id}.${level}.m4a`);
    writeWav(wav, s);
    execFileSync("afconvert", ["-f", "m4af", "-d", "aac", "-b", "32000", wav, m4a]);
    made.push({ id: c.id, level, file: m4a, seconds: +(s.length / RATE).toFixed(2) });
  }
}
writeFileSync(join(out, "clips.json"), JSON.stringify(made, null, 1) + "\n");
const total = made.reduce((a, m) => a + m.seconds, 0);
console.log(`${made.length} clips, ${total.toFixed(0)} s of audio; Nova-3 estimate ${Math.ceil(total / 60 * 472.73)} Neurons (daily cap 6,000)`);

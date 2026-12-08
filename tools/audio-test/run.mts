// JobGuard audio test, step 2 (Mac, uses the preview's speech relay): send each clip through the REAL hosted-speech
// route code (transcribeClip from apps/web) and the existing Workers AI account, with the existing shared daily quota.
//   npx tsx run.mts --repo ~/Claude/Projects/jobguard-tommy-preview [--relay 3402] [--max-neurons 3000] [--preflight]
// Needs the Tommy preview's relay (tools/tommy-preview/relay.mjs) listening on 127.0.0.1:<relay>.
// Spending: every clip is reserved in the same 6,000-Neuron daily quota the preview uses (about 7p a day at Cloudflare's
// paid rate, inside the 10,000 free). This script stops itself at --max-neurons, on any refusal, and as soon as the
// route falls back to Whisper (that means Nova's share of today's allowance is used up, which would also affect a demo).
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name: string, fallback?: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const repo = resolve((arg("repo") ?? "").replace(/^~/, process.env.HOME ?? "~"));
const relay = arg("relay", "3402")!, maxNeurons = Number(arg("max-neurons", "3000")), preflight = process.argv.includes("--preflight");
const server = await import(join(repo, "apps/web/app/lib/hosted-speech-server.ts"));
const { remoteQuota } = await import(join(repo, "apps/web/app/lib/speech-quota.ts"));
const { audioFacts } = await import(join(repo, "apps/web/app/lib/audio-duration.ts"));
const clips: { id: string; level: string; file: string; seconds: number }[] = JSON.parse(readFileSync(join(here, "audio/clips.json"), "utf8"));

// The route charges the longer of the frames' length and a size floor; work out the same figure before spending.
const MP4_CAP = server.HOSTED_SPEECH_MAX_BYTES, MAX_S = server.HOSTED_SPEECH_MAX_SECONDS;
let planned = 0;
for (const clip of clips) {
  const bytes = new Uint8Array(readFileSync(clip.file));
  const facts = audioFacts("audio/mp4", bytes);
  if (server.sniffAudio(bytes) !== "audio/mp4" || facts.seconds === null || facts.video) throw new Error(`route would refuse ${clip.file} (${JSON.stringify(facts)})`);
  planned += Math.ceil(472.73 * Math.max(1, Math.ceil(facts.seconds), Math.ceil(bytes.byteLength * MAX_S / MP4_CAP)) / 60);
}
console.log(`${clips.length} clips pass the route's checks; Nova-3 cost about ${planned} Neurons (stop at ${maxNeurons})`);
if (preflight) process.exit(0);

const base = `http://127.0.0.1:${relay}`;
let raw: unknown = null;
const ai = {
  async run(model: string, input: Record<string, unknown>) {
    const { audio, ...params } = input as { audio?: { body: ReadableStream<Uint8Array>; contentType?: string } } & Record<string, unknown>;
    let body: Record<string, unknown> = { model, input };
    if (audio && typeof audio === "object" && "body" in audio) {
      const bytes = new Uint8Array(await new Response(audio.body).arrayBuffer());
      body = { model, input: params, audio: { b64: Buffer.from(bytes).toString("base64"), contentType: audio.contentType } };
    }
    const response = await fetch(`${base}/ai`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`relay ${response.status}`);
    raw = await response.json();
    return raw;
  },
};
const quota = remoteQuota({ fetch: (_input: string, init?: RequestInit) => fetch(`${base}/quota`, init) });
const env = { JOBGUARD_ENV: "synthetic_demo", JOBGUARD_HOSTED_SPEECH: server.HOSTED_SPEECH_FLAG };
const principal = `audio-test-${new Date().toISOString().slice(0, 10)}`;

mkdirSync(join(here, "results"), { recursive: true });
const outFile = join(here, "results", `raw-${Date.now()}.jsonl`);
let spent = 0, sent = 0;
for (const clip of clips) {
  const bytes = new Uint8Array(readFileSync(clip.file));
  const need = Math.ceil(472.73 * Math.max(1, Math.ceil(audioFacts("audio/mp4", bytes).seconds!), Math.ceil(bytes.byteLength * MAX_S / MP4_CAP)) / 60);
  if (spent + need > maxNeurons) { console.log(`stopping: next clip would pass --max-neurons ${maxNeurons}`); break; }
  raw = null;
  const answer = await server.transcribeClip({
    env, ai, quota, checkedOrigin: true, contentType: "audio/mp4", declaredSeconds: String(Math.ceil(clip.seconds)),
    contentLength: String(bytes.byteLength), search: "", authenticate: async () => principal, readBody: async () => bytes,
  });
  sent++; spent += need;
  const alt = (raw as { results?: { channels?: { alternatives?: { words?: unknown[] }[] }[] } } | null)?.results?.channels?.[0]?.alternatives?.[0];
  appendFileSync(outFile, JSON.stringify({ id: clip.id, level: clip.level, status: answer.status, ...answer.body, words: alt?.words ?? null }) + "\n");
  console.log(`${clip.id} ${clip.level}: ${answer.status} ${answer.body.engine ?? answer.body.code} ${String(answer.body.text ?? "").slice(0, 90)}`);
  if (answer.status !== 200) { console.log("stopping: the route refused (see code above)"); break; }
  if (answer.body.engine !== "nova-3") { console.log("stopping: the route fell back to Whisper, so Nova's share of today's allowance is used"); break; }
}
writeFileSync(join(here, "results", "latest.txt"), outFile + "\n");
console.log(`sent ${sent} clips, about ${spent} Neurons; transcripts in ${outFile}. Next: node grade.mjs --repo ${repo}`);

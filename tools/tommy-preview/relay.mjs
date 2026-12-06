// PREVIEW ONLY (Tommy preview, never merged). Loopback speech relay for the local V2 stack.
// The web process may only open loopback sockets (tommy-network.mjs), so its hosted-speech route posts here and this
// process forwards to the preview's front Worker, which holds the Workers AI binding and the shared quota.
//   TOMMY_FRONT=https://jobguard-v2-preview.<sub>.workers.dev TOMMY_RELAY_KEY=... node tools/tommy-preview/relay.mjs
//   TOMMY_RELAY_FAKE=1 node tools/tommy-preview/relay.mjs   (tests: canned words, quota always yes)
import { createServer } from "node:http";

const front = process.env.TOMMY_FRONT;
const key = process.env.TOMMY_RELAY_KEY;
const fake = process.env.TOMMY_RELAY_FAKE === "1";
const FAKE_TEXT = process.env.TOMMY_RELAY_FAKE_TEXT ?? "Kitchen. Fit six double sockets at 45 pounds each. Hall. Paint the walls, 300 pounds.";
let fakeCalls = 0;
if (!fake && (!front || !key)) throw new Error("set TOMMY_FRONT and TOMMY_RELAY_KEY (or TOMMY_RELAY_FAKE=1)");

async function readBody(request) {
  const parts = [];
  let size = 0;
  for await (const part of request) { size += part.length; if (size > 4 * 1024 * 1024) throw new Error("too large"); parts.push(part); }
  return Buffer.concat(parts);
}

createServer(async (request, response) => {
  const send = (status, body) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(body)); };
  try {
    if (request.method !== "POST" || !["/ai", "/quota"].includes(request.url)) return send(404, { code: "NOT_FOUND" });
    const body = await readBody(request);
    if (fake) {
      if (request.url === "/quota") return send(200, { ok: true });
      const { model } = JSON.parse(body.toString("utf8"));
      // Parts split by "|" come back one per clip, in turn (one clip is sent per pause).
      const parts = FAKE_TEXT.split("|").map(part => part.trim());
      const text = parts[fakeCalls++ % parts.length];
      return send(200, model.includes("nova") ? { results: { channels: [{ alternatives: [{ transcript: text, words: [{ end: 6 }] }] }] } } : { text, transcription_info: { duration: 6 } });
    }
    const upstream = await fetch(`${front}/__relay${request.url}`, { method: "POST", headers: { "Content-Type": "application/json", "x-relay-key": key }, body });
    response.writeHead(upstream.status, { "Content-Type": "application/json" });
    response.end(Buffer.from(await upstream.arrayBuffer()));
  } catch { send(502, { code: "RELAY_FAILED" }); }
}).listen(3402, "127.0.0.1", () => console.log(`Tommy speech relay on 127.0.0.1:3402 (${fake ? "fake" : front})`));

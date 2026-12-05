// jobguard-speech-quota: one Durable Object holding the hosted-speech usage limits for every jobguard-demo instance.
// Reached only through the jobguard-demo service binding SPEECH_QUOTA (no public route: workers_dev and preview URLs off).
// Holds no audio or words: a per-session digest, timestamps and Neuron counts, reset each UTC day.
import { DurableObject } from "cloudflare:workers";
import { applyQuota, emptyQuota } from "../app/lib/speech-quota.ts";

export class SpeechQuota extends DurableObject {
  async fetch(request) {
    let body;
    try { body = await request.json(); } catch { return Response.json({ ok: false, code: "BAD_REQUEST" }, { status: 400 }); }
    // Requests to one Durable Object run one at a time, and storage awaits keep other requests out, so this is atomic.
    const state = (await this.ctx.storage.get("quota")) ?? emptyQuota();
    const answer = applyQuota(state, body);
    await this.ctx.storage.put("quota", state);
    return Response.json(answer);
  }
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const stub = env.SPEECH_QUOTA_DO.get(env.SPEECH_QUOTA_DO.idFromName("global"));
    return stub.fetch(request);
  },
};

// Worker entry: the OpenNext worker, with the speech upload size gate in front of it (V2-SQ-P).
import openNext from "./.open-next/worker.js";
import { speechUploadRefusal } from "./worker-speech-gate.mjs";
export { DOQueueHandler, DOShardedTagCache, BucketCachePurge } from "./.open-next/worker.js";

export default {
  async fetch(request, env, ctx) {
    return speechUploadRefusal(request) ?? openNext.fetch(request, env, ctx);
  },
};

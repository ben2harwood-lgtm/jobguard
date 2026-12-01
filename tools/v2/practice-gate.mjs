// V2-PAIR-1, local V2 stack only: the launcher preloads this into the web process (--import), so the web proxy finds
// the API's linked-practice gate on globalThis and never imports the API package itself. A proxy import would be
// traced into the Cloudflare Workers bundle, and an import built at run time can't be checked by C-OPS-1.
if (process.env.JOBGUARD_LOCAL_V2 === "1") {
  const { linkedPracticeRequestRefusal } = await import(new URL("../../apps/api/dist/auth/index.js", import.meta.url).href);
  globalThis[Symbol.for("jobguard.v2.practiceGate")] = linkedPracticeRequestRefusal;
}

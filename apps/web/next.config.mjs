const localV2Api = process.env.JOBGUARD_LOCAL_V2 === "1" && process.env.NEXT_PUBLIC_API_URL === "/api/v2-backend";

/** @type {import('next').NextConfig} */
const nextConfig = {
  ...(process.env.JOBGUARD_LOCAL_V2 === "1" ? { devIndicators: false } : {}),
  // OpenNext copies the full external package, including its workerd exports.
  // Next's Node trace otherwise includes only pg-cloudflare's empty fallback.
  serverExternalPackages: ["pg-cloudflare"],
  // next dev logs every matched path by default. These bearer exclusions don't cover
  // next start, which can print req.url on an unhandled failure.
  // deploy/pilot/Caddyfile enables no access log.
  logging: { incomingRequests: { ignore: [/^\/api\/v2\/calendar\//u, /^\/handover\//u, /^\/reply\//u] } },
  // V2 only: lets the quote screen ask for "don't forget" prompts and the job page read profit so far. Outside V2
  // the flag is absent, so the browser makes no extra request.
  ...(process.env.JOBGUARD_LOCAL_V2 === "1" ? { env: { NEXT_PUBLIC_JOBGUARD_V2_QUOTE_PROMPTS: "1", NEXT_PUBLIC_JOBGUARD_V2_PROFIT: "1" } } : {}),
  ...(localV2Api ? {
    // next dev only. The pilot image builds with JOBGUARD_LOCAL_V2=1 but no AUTH_ALLOWED_ORIGIN (PH-1).
    allowedDevOrigins: process.env.AUTH_ALLOWED_ORIGIN ? [new URL(process.env.AUTH_ALLOWED_ORIGIN).hostname] : [],
    async rewrites() {
      // Existing Next API routes still handle sign-in and the web workflow.
      return { fallback: [{ source: "/api/v2-backend/:path*", destination: "http://127.0.0.1:3401/:path*" }] };
    },
  } : {}),
};

export default nextConfig;

import { v2FeatureMode } from "@jobguard/core";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Sign-in code requests are rate-limited per client address. Behind a proxy the socket address is the proxy, so every
 * client would share one allowance and one busy builder could lock the rest out. The Cloudflare edge sets
 * CF-Connecting-IP (overwriting any value the client sent), so it is trusted only where every request comes through it:
 * - the Workers deployment (JOBGUARD_HOSTING=cloudflare), as before;
 * - the pilot stack (PH-2): V2 pilot mode with JOBGUARD_CLIENT_IP_HEADER=cf-connecting-ip. Its only way in is the
 *   Cloudflare Tunnel; compose publishes no port.
 * Anywhere else the header is ignored.
 */
export function forwardedClientAddressTrusted(env: Env): boolean {
  return env.JOBGUARD_HOSTING === "cloudflare" ||
    (v2FeatureMode(env) === "pilot" && env.JOBGUARD_CLIENT_IP_HEADER === "cf-connecting-ip");
}

/** A canonical IPv4 or IPv6 literal from CF-Connecting-IP, or null when it is missing or malformed. */
export function parseClientAddress(address: string | null | undefined): string | null {
  if (!address) return null;
  if (address.includes(":")) {
    // The URL parser validates and canonicalizes a bracketed IPv6 literal.
    if (!/^[0-9a-f:.]+$/i.test(address)) return null;
    try { return new URL(`http://[${address}]`).hostname.slice(1, -1); }
    catch { return null; }
  }
  const octets = address.split(".");
  return octets.length === 4 && octets.every(octet => /^(0|[1-9]\d{0,2})$/.test(octet) && Number(octet) <= 255)
    ? address : null;
}

/** The trusted client address, or null to use the caller's own fallback bucket. */
export function trustedClientAddress(env: Env, header: string | null | undefined): string | null {
  return forwardedClientAddressTrusted(env) ? parseClientAddress(header) : null;
}

/**
 * Verifies the conduit gateway's service-to-service auth header
 * (gateway#377 parity — closes the confused-deputy gap where a compromised
 * sibling sidecar in the shared ACA environment could otherwise impersonate
 * the gateway to this container).
 *
 * The proof includes a per-request nonce. The signature is derived from the
 * timestamp and nonce, so a valid proof cannot be replayed for a different
 * request without the gateway's secret.
 *
 * `secret` is treated as an opaque value: the gateway derives a per-vendor
 * subkey from its master secret, and this container is provisioned with only
 * its own derived value.
 *
 * Empty secret => always returns false. That is not a production bypass:
 * the HTTP transport refuses to start when CONDUIT_S2S_SECRET is empty or a
 * known placeholder, unless MCP_ALLOW_INSECURE_DEV=1, which is local
 * development only and listens on 127.0.0.1.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** Request header carrying the S2S proof. Node lowercases incoming header names. */
export const S2S_HEADER = "x-gateway-s2s";

const HEADER_VALUE_RE = /^t=(\d{1,15}),n=([0-9a-f]{32}),v1=([0-9a-f]{64})$/;
const usedProofs = new Map<string, number>();
let lastEvictionSecond = -1;

export function resetS2sVerificationForTests(): void {
  usedProofs.clear();
  lastEvictionSecond = -1;
}

function evictExpiredProofs(nowSeconds: number): void {
  for (const [proofId, expiresAt] of usedProofs) {
    if (expiresAt < nowSeconds) {
      usedProofs.delete(proofId);
    }
  }
}

export function verifyS2sHeader(
  headerValue: string | undefined,
  secret: string,
  maxSkewSeconds = 300
): boolean {
  if (!secret || !headerValue) return false;
  const match = HEADER_VALUE_RE.exec(headerValue);
  if (!match) return false;
  const t = Number(match[1]);
  const nonce = match[2];
  const providedSignature = match[3];
  if (!Number.isSafeInteger(t)) return false;
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - t) > maxSkewSeconds) return false;
  const expected = createHmac("sha256", secret).update(`t=${t}:n=${nonce}`).digest();
  const provided = Buffer.from(providedSignature, "hex");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return false;
  // Only gateway-signed proofs reach the replay cache, so unauthenticated callers
  // cannot make the listener scan it. Evict only when the clock second advances,
  // which bounds the O(n) sweep to once per second instead of once per request.
  if (nowSeconds !== lastEvictionSecond) {
    evictExpiredProofs(nowSeconds);
    lastEvictionSecond = nowSeconds;
  }
  const proofId = `${t}:${nonce}:${providedSignature}`;
  if (usedProofs.has(proofId)) return false;
  usedProofs.set(proofId, t + maxSkewSeconds);
  return true;
}

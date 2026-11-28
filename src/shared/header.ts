/**
 * The echo header contract (see README, "Header contract"):
 *
 *   x-testchimp-flags: v1.<base64url(JSON array of {k, v, p})>
 *   x-testchimp-flags-truncated: 1   (only when entries were dropped to fit the cap)
 *
 * The encoded value stays within 4096 bytes. Entries are deduplicated by (k, v).
 */

export const FLAG_HEADER = 'x-testchimp-flags';
export const FLAG_TRUNCATED_HEADER = 'x-testchimp-flags-truncated';
export const MAX_HEADER_BYTES = 4096;
export const UNKNOWN_PROVIDER = 'unknown';

/** Bounds per-request memory. A request that evaluates more distinct arms than this keeps the first ones. */
const MAX_COLLECTED_ENTRIES = 1000;

export interface FlagEntry {
  /** Flag key. */
  k: string;
  /** Arm (variant) value, already normalized to a string. */
  v: string;
  /** Provider id: openfeature, launchdarkly, posthog, statsig or unknown. */
  p: string;
}

/** Per-request set of distinct (flag, arm) pairs. The first provider seen for a pair wins. */
export class FlagCollector {
  private readonly entries = new Map<string, FlagEntry>();

  add(flagKey: string, variant: string, providerId: string = UNKNOWN_PROVIDER): void {
    if (!flagKey) return;
    const key = `${flagKey}\u0000${variant}`;
    if (this.entries.has(key) || this.entries.size >= MAX_COLLECTED_ENTRIES) return;
    this.entries.set(key, { k: flagKey, v: variant, p: providerId || UNKNOWN_PROVIDER });
  }

  get size(): number {
    return this.entries.size;
  }

  list(): FlagEntry[] {
    return [...this.entries.values()];
  }
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** base64url without padding, computed from UTF-8 bytes. Uses btoa, so it runs in browsers and Node. */
export function base64UrlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Encode entries under the 4096-byte cap. Keeps the first entries that fit, in order, and reports whether any
 * were dropped. The value is empty when not even the first entry fits.
 */
export function encodeFlagHeader(entries: readonly FlagEntry[]): { value: string; truncated: boolean } {
  const kept: FlagEntry[] = [];
  let truncated = false;
  for (const entry of entries) {
    const candidate = `v1.${base64UrlEncode(JSON.stringify([...kept, entry]))}`;
    if (utf8ByteLength(candidate) > MAX_HEADER_BYTES) {
      truncated = true;
      break;
    }
    kept.push(entry);
  }
  if (kept.length === 0) return { value: '', truncated };
  return { value: `v1.${base64UrlEncode(JSON.stringify(kept))}`, truncated };
}

/** Headers to add to a response, or undefined when there is nothing to report. */
export function flagResponseHeaders(collector: FlagCollector): Record<string, string> | undefined {
  if (collector.size === 0) return undefined;
  const { value, truncated } = encodeFlagHeader(collector.list());
  if (value === '') return undefined;
  const headers: Record<string, string> = { [FLAG_HEADER]: value };
  if (truncated) headers[FLAG_TRUNCATED_HEADER] = '1';
  return headers;
}

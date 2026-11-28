/**
 * Shared helpers for the test suite. Tests run against the built `dist/` (run `npm run build` first; `npm test`
 * does it), so they exercise the same files that are published.
 */

/**
 * Decode `v1.<base64url(JSON)>` the way the TestChimp reporter does. Returns null for a value without the
 * prefix. Throws for a malformed body, so a test fails loudly instead of passing on bad data.
 */
function decodeFlagHeader(raw) {
  if (!raw || !raw.startsWith('v1.')) return null;
  const body = raw.slice(3);
  if (!/^[A-Za-z0-9_-]*$/.test(body)) throw new Error(`header is not base64url: ${raw.slice(0, 20)}`);
  return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
}

/** Sorted (k, v, p) triples, so assertions do not depend on order. */
function entriesOf(raw) {
  return decodeFlagHeader(raw)
    .map((e) => `${e.k}=${e.v}@${e.p}`)
    .sort();
}

module.exports = { decodeFlagHeader, entriesOf };

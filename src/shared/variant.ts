/** Longest variant string kept. JSON and number values with no named variations can be long. */
export const MAX_VARIANT_LENGTH = 128;

/**
 * Normalize a flag value to the string the coverage model stores, matching `@testchimp/playwright`:
 * booleans become "true"/"false", numbers become their decimal text, objects become JSON. Returns undefined
 * when the value has no representation (for example a function), so the caller skips it.
 */
export function normalizeVariant(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  let text: string | undefined;
  if (value === null) {
    text = 'null';
  } else if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    text = String(value);
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      return undefined;
    }
  }
  if (text === undefined) return undefined;
  return text.length > MAX_VARIANT_LENGTH ? text.slice(0, MAX_VARIANT_LENGTH) : text;
}

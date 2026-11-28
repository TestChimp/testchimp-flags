/**
 * `@testchimp/flags/web`: report flag evaluations made in the browser to a TestChimp test.
 *
 * Safety: every function here does nothing unless `globalThis.__TESTCHIMP_FLAGS__` exists. The TestChimp
 * Playwright fixture defines that global, and only in tests. In production there is no global, so the hooks
 * install no wrappers, make no calls and throw nothing.
 */
import { normalizeVariant } from '../shared/variant';
import { openFeatureHook } from '../shared/openfeature';

interface FlagsGlobal {
  record?: (entry: { k: string; v: string; p: string }) => void;
}

const instrumented = new WeakSet<object>();

function flagsGlobal(): FlagsGlobal | undefined {
  const candidate = (globalThis as unknown as { __TESTCHIMP_FLAGS__?: FlagsGlobal }).__TESTCHIMP_FLAGS__;
  return candidate && typeof candidate.record === 'function' ? candidate : undefined;
}

/** True only inside a TestChimp test. Use it to skip any setup that is not needed in production. */
export function isTestChimpCaptureActive(): boolean {
  return flagsGlobal() !== undefined;
}

/**
 * Low-level: report one evaluation. `variant` is normalized (booleans become "true"/"false", objects JSON).
 * `providerId` is the provider the value came from (`launchdarkly`, `posthog`, `openfeature` or your own id).
 */
export function reportFlag(flagKey: string, variant: unknown, providerId = 'unknown'): void {
  try {
    const target = flagsGlobal();
    if (!target || !flagKey) return;
    const v = normalizeVariant(variant);
    if (v === undefined) return;
    target.record?.({ k: flagKey, v, p: providerId });
  } catch {
    /* reporting must never affect the app */
  }
}

/**
 * OpenFeature web SDK hook. Add it globally or per client:
 *   OpenFeature.addHooks(createOpenFeatureHook());
 * Reports the flag key and variant after each successful evaluation, falling back to the resolved value.
 */
export function createOpenFeatureHook() {
  return openFeatureHook(reportFlag);
}

interface LaunchDarklyFlagUsedInspector {
  type: 'flag-used';
  name: string;
  method: (flagKey: string, flagDetail: { value?: unknown } | undefined) => void;
}

/** The LaunchDarkly `flag-used` inspector. Use `instrumentLaunchDarkly` instead unless you build options yourself. */
export function launchDarklyInspector(): LaunchDarklyFlagUsedInspector {
  return {
    type: 'flag-used',
    name: 'testchimp-flags',
    method: (flagKey, flagDetail) => reportFlag(flagKey, flagDetail?.value, 'launchdarkly'),
  };
}

/**
 * LaunchDarkly JS client. Inspectors can only be set when the client is initialized, so pass the options you
 * give to `LDClient.initialize` through this function. It returns a new options object with the inspector
 * added, or the same options object unchanged when TestChimp is not capturing.
 *
 *   const client = LDClient.initialize(id, context, instrumentLaunchDarkly({ bootstrap }));
 */
export function instrumentLaunchDarkly<T extends { inspectors?: unknown[] }>(options: T): T {
  if (!isTestChimpCaptureActive()) return options;
  const others = (options.inspectors ?? []).filter(
    (inspector) => (inspector as { name?: string } | undefined)?.name !== 'testchimp-flags'
  );
  return { ...options, inspectors: [...others, launchDarklyInspector()] };
}

type CaptureFn = (...args: unknown[]) => unknown;

/**
 * PostHog JS. PostHog reports each evaluation as a `$feature_flag_called` event, emitted through
 * `posthog.capture`. This wraps `capture` on the instance and reads the event; the original call and its
 * result are unchanged. Lookups made with `send_event: false` emit no event, so they are not captured.
 *
 *   posthog.init(key, options); instrumentPostHog(posthog);
 */
export function instrumentPostHog<T extends object>(posthog: T): T {
  if (!isTestChimpCaptureActive() || instrumented.has(posthog)) return posthog;
  const target = posthog as unknown as { capture?: CaptureFn };
  const original = target.capture;
  if (typeof original !== 'function') return posthog;
  instrumented.add(posthog);
  target.capture = function (this: unknown, ...args: unknown[]) {
    try {
      const [event, properties] = args;
      if (event === '$feature_flag_called' && properties && typeof properties === 'object') {
        const p = properties as Record<string, unknown>;
        if (typeof p.$feature_flag === 'string') {
          reportFlag(p.$feature_flag, p.$feature_flag_response, 'posthog');
        }
      }
    } catch {
      /* never affects the app */
    }
    return original.apply(this, args);
  };
  return posthog;
}

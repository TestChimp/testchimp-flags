/**
 * `@testchimp/flags/web`. Two properties matter most:
 * 1. Outside a TestChimp test (no `__TESTCHIMP_FLAGS__` global) nothing happens: no wrappers, no calls, no
 *    network, no exceptions. This is the production safety check.
 * 2. Inside a test, each provider's evaluation reaches the fixture's `record` with the right key, arm and provider.
 */
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const web = () => require('../dist/web/index.js');

/** Install a fake fixture global that collects `record` calls. */
function installFixtureGlobal() {
  const records = [];
  globalThis.__TESTCHIMP_FLAGS__ = { v: 1, record: (e) => records.push(e) };
  return records;
}

let originalFetch;
beforeEach(() => {
  delete globalThis.__TESTCHIMP_FLAGS__;
  originalFetch = globalThis.fetch;
  // Any network call from the package is a failure.
  globalThis.fetch = () => {
    throw new Error('@testchimp/flags must not make network calls');
  };
});

afterEach(() => {
  delete globalThis.__TESTCHIMP_FLAGS__;
  globalThis.fetch = originalFetch;
});

// ---- production: no fixture global ---------------------------------------

test('outside a test: reportFlag does nothing and never throws', () => {
  assert.equal(web().isTestChimpCaptureActive(), false);
  assert.doesNotThrow(() => web().reportFlag('new-checkout', true, 'launchdarkly'));
});

test('outside a test: instrumentLaunchDarkly returns the same options object, with no inspector', () => {
  const options = { bootstrap: 'localStorage' };
  const result = web().instrumentLaunchDarkly(options);
  assert.equal(result, options);
  assert.equal(result.inspectors, undefined);
});

test('outside a test: instrumentPostHog returns the same instance and leaves capture untouched', () => {
  const capture = function capture() {
    return 'original';
  };
  const posthog = { capture };
  assert.equal(web().instrumentPostHog(posthog), posthog);
  assert.equal(posthog.capture, capture);
});

test('outside a test: the OpenFeature hook runs without error and makes no calls', () => {
  const hook = web().createOpenFeatureHook();
  assert.doesNotThrow(() => hook.after({ flagKey: 'x' }, { value: true }));
});

// ---- inside a test: each provider reports -------------------------------

test('reportFlag normalizes the arm and passes the provider id to the fixture', () => {
  const records = installFixtureGlobal();
  web().reportFlag('new-checkout', true, 'launchdarkly');
  web().reportFlag('price', { tier: 'gold' }, 'posthog');
  web().reportFlag('empty', undefined, 'posthog');
  web().reportFlag('', 'x', 'posthog');
  assert.deepEqual(records, [
    { k: 'new-checkout', v: 'true', p: 'launchdarkly' },
    { k: 'price', v: '{"tier":"gold"}', p: 'posthog' },
  ]);
});

test('reportFlag truncates long variants to 128 characters', () => {
  const records = installFixtureGlobal();
  web().reportFlag('big', 'x'.repeat(300), 'unknown');
  assert.equal(records[0].v.length, 128);
});

test('reportFlag never throws when the fixture global is broken', () => {
  globalThis.__TESTCHIMP_FLAGS__ = {
    record: () => {
      throw new Error('fixture failure');
    },
  };
  assert.doesNotThrow(() => web().reportFlag('x', true, 'unknown'));
});

test('OpenFeature hook reports the variant, falling back to the value', () => {
  const records = installFixtureGlobal();
  const hook = web().createOpenFeatureHook();
  hook.after({ flagKey: 'by-context' }, { variant: 'blue', value: 'x' });
  hook.after({ flagKey: 'by-context' }, { value: 42 });
  hook.after(undefined, { flagKey: 'by-details', value: true });
  assert.deepEqual(records, [
    { k: 'by-context', v: 'blue', p: 'openfeature' },
    { k: 'by-context', v: '42', p: 'openfeature' },
    { k: 'by-details', v: 'true', p: 'openfeature' },
  ]);
});

test('LaunchDarkly: instrumentLaunchDarkly adds one flag-used inspector, and only once', () => {
  installFixtureGlobal();
  const first = web().instrumentLaunchDarkly({ bootstrap: 'x', inspectors: [{ type: 'other', name: 'app' }] });
  const second = web().instrumentLaunchDarkly(first);
  const inspectors = second.inspectors.filter((i) => i.name === 'testchimp-flags');
  assert.equal(inspectors.length, 1);
  assert.equal(inspectors[0].type, 'flag-used');
  assert.equal(second.bootstrap, 'x');
  assert.equal(second.inspectors.length, 2, 'the app inspector is kept');
});

test('LaunchDarkly: the inspector reports the flag value the SDK returned', () => {
  const records = installFixtureGlobal();
  const options = web().instrumentLaunchDarkly({});
  const inspector = options.inspectors[0];
  inspector.method('pricing-v2', { value: 'gold', variationIndex: 1 }, { kind: 'user' });
  inspector.method('new-checkout', { value: false }, {});
  assert.deepEqual(records, [
    { k: 'pricing-v2', v: 'gold', p: 'launchdarkly' },
    { k: 'new-checkout', v: 'false', p: 'launchdarkly' },
  ]);
});

test('PostHog: a $feature_flag_called capture is reported, and the original capture still runs', () => {
  const records = installFixtureGlobal();
  const seen = [];
  const posthog = {
    name: 'ph',
    capture(event, properties) {
      seen.push([this.name, event, properties]);
      return 'sent';
    },
  };
  web().instrumentPostHog(posthog);
  const result = posthog.capture('$feature_flag_called', {
    $feature_flag: 'price-test',
    $feature_flag_response: 'control',
  });
  assert.equal(result, 'sent', 'the return value passes through');
  assert.deepEqual(seen, [
    ['ph', '$feature_flag_called', { $feature_flag: 'price-test', $feature_flag_response: 'control' }],
  ]);
  assert.deepEqual(records, [{ k: 'price-test', v: 'control', p: 'posthog' }]);
});

test('PostHog: other events are not reported, and instrumenting twice wraps once', () => {
  const records = installFixtureGlobal();
  const posthog = { capture: () => 'ok' };
  web().instrumentPostHog(posthog);
  web().instrumentPostHog(posthog);
  posthog.capture('page_view', { $feature_flag: 'ignored' });
  posthog.capture('$feature_flag_called', { $feature_flag: 'once', $feature_flag_response: true });
  assert.deepEqual(records, [{ k: 'once', v: 'true', p: 'posthog' }]);
});

test('ESM build loads and exposes the same API', async () => {
  const { pathToFileURL } = require('node:url');
  const path = require('node:path');
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'dist', 'web', 'index.mjs')).href);
  for (const name of [
    'reportFlag',
    'createOpenFeatureHook',
    'instrumentLaunchDarkly',
    'launchDarklyInspector',
    'instrumentPostHog',
    'isTestChimpCaptureActive',
  ]) {
    assert.equal(typeof mod[name], 'function', name);
  }
});

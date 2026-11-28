/**
 * `@testchimp/flags/server`. Covers:
 * - inactive (TESTCHIMP_FLAG_ECHO unset): no header, no state, no exceptions;
 * - active: the header carries each request's own arms, through every route shape (res.end, res.write, Fetch
 *   Response, Fastify hooks), with concurrent requests never mixing flags;
 * - the header contract: dedupe, 4 KB cap, truncation marker;
 * - the Node provider adapters (OpenFeature, LaunchDarkly Node, PostHog Node).
 */
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { decodeFlagHeader, entriesOf } = require('./helpers');

const server = () => require('../dist/server/index.js');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FLAG_HEADER = 'x-testchimp-flags';

beforeEach(() => {
  delete process.env.TESTCHIMP_FLAG_ECHO;
});

afterEach(() => {
  delete process.env.TESTCHIMP_FLAG_ECHO;
});

/** Start an http server for `handler`. Returns the base URL and a close function. */
async function listen(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        srv.closeAllConnections();
        srv.close(resolve);
      }),
  };
}

/** Run `fn` inside a collector and return the decoded entries that the wrapped response would carry. */
async function collectWithin(fn) {
  const { withFlagCollection } = server();
  const wrapped = withFlagCollection(async () => {
    await fn();
    return new Response('ok');
  });
  const response = await wrapped();
  const raw = response.headers.get(FLAG_HEADER);
  return raw ? entriesOf(raw) : null;
}

// ---- inactive: production behaviour --------------------------------------

test('inactive: middleware passes through and adds no header', async () => {
  const { flagCollectionMiddleware, reportFlag } = server();
  const mw = flagCollectionMiddleware();
  const app = http.createServer((req, res) =>
    mw(req, res, () => {
      reportFlag('new-checkout', true, 'launchdarkly');
      res.end('ok');
    })
  );
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const { port } = app.address();
  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(await response.text(), 'ok');
  assert.equal(response.headers.get(FLAG_HEADER), null);
  app.closeAllConnections();
  await new Promise((resolve) => app.close(resolve));
});

test('inactive: withFlagCollection returns the handler result unchanged', async () => {
  const { withFlagCollection } = server();
  const result = { value: 1 };
  const wrapped = withFlagCollection(() => result);
  assert.equal(await wrapped(), result);
});

test('inactive: reportFlag and the adapters never throw and do not change the client', () => {
  const { reportFlag, instrumentLaunchDarklyNode, instrumentPostHogNode, isEchoActive } = server();
  assert.equal(isEchoActive(), false);
  assert.doesNotThrow(() => reportFlag('x', true, 'launchdarkly'));
  const ld = { addHook: () => assert.fail('addHook must not be called when inactive') };
  assert.equal(instrumentLaunchDarklyNode(ld), ld);
  const getFeatureFlag = async () => 'red';
  const ph = { getFeatureFlag };
  instrumentPostHogNode(ph);
  assert.equal(ph.getFeatureFlag, getFeatureFlag);
});

// ---- active: header on real responses ------------------------------------

test('active: the echo env var accepts 1 and true, and nothing else', () => {
  const { isEchoActive } = server();
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  assert.equal(isEchoActive(), true);
  process.env.TESTCHIMP_FLAG_ECHO = 'true';
  assert.equal(isEchoActive(), true);
  process.env.TESTCHIMP_FLAG_ECHO = '0';
  assert.equal(isEchoActive(), false);
});

test('active: a res.end response carries the request flags, and dedupes repeats', async () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { flagCollectionMiddleware, reportFlag } = server();
  const mw = flagCollectionMiddleware();
  const app = await listen((req, res) =>
    mw(req, res, () => {
      reportFlag('new-checkout', true, 'launchdarkly');
      reportFlag('new-checkout', true, 'launchdarkly');
      reportFlag('new-checkout', false, 'launchdarkly');
      res.end('ok');
    })
  );
  try {
    const response = await fetch(app.url);
    assert.deepEqual(entriesOf(response.headers.get(FLAG_HEADER)), [
      'new-checkout=false@launchdarkly',
      'new-checkout=true@launchdarkly',
    ]);
    assert.equal(response.headers.get('x-testchimp-flags-truncated'), null);
  } finally {
    await app.close();
  }
});

test('active: a streaming response (res.write, then end) also carries the header', async () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { flagCollectionMiddleware, reportFlag } = server();
  const mw = flagCollectionMiddleware();
  const app = await listen((req, res) =>
    mw(req, res, () => {
      reportFlag('stream-flag', 'on', 'posthog');
      res.write('part-1');
      res.end('part-2');
    })
  );
  try {
    const response = await fetch(app.url);
    assert.equal(await response.text(), 'part-1part-2');
    assert.deepEqual(entriesOf(response.headers.get(FLAG_HEADER)), ['stream-flag=on@posthog']);
  } finally {
    await app.close();
  }
});

test('active: a request that evaluated no flags gets no header', async () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { flagCollectionMiddleware } = server();
  const mw = flagCollectionMiddleware();
  const app = await listen((req, res) => mw(req, res, () => res.end('ok')));
  try {
    const response = await fetch(app.url);
    assert.equal(response.headers.get(FLAG_HEADER), null);
  } finally {
    await app.close();
  }
});

test('active: 100 interleaved requests each get only their own flags', async () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { flagCollectionMiddleware, reportFlag } = server();
  const mw = flagCollectionMiddleware();
  const app = await listen((req, res) =>
    mw(req, res, async () => {
      const i = new URL(req.url, 'http://x').searchParams.get('i');
      reportFlag('shared', true, 'launchdarkly');
      await delay(Math.random() * 20);
      reportFlag(`flag-${i}`, 'on', 'posthog');
      await delay(Math.random() * 20);
      reportFlag('per-request-arm', i, 'openfeature');
      res.end(i);
    })
  );
  try {
    const responses = await Promise.all(
      Array.from({ length: 100 }, (_, i) => fetch(`${app.url}/?i=${i}`).then(async (r) => ({ i, r, body: await r.text() })))
    );
    for (const { i, r, body } of responses) {
      assert.equal(body, String(i));
      assert.deepEqual(entriesOf(r.headers.get(FLAG_HEADER)), [
        `flag-${i}=on@posthog`,
        `per-request-arm=${i}@openfeature`,
        'shared=true@launchdarkly',
      ]);
    }
  } finally {
    await app.close();
  }
});

test('active: more than 4 KB of arms is capped, the first ones are kept, and the truncated marker is set', async () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { flagCollectionMiddleware, reportFlag } = server();
  const mw = flagCollectionMiddleware();
  const app = await listen((req, res) =>
    mw(req, res, () => {
      for (let i = 0; i < 400; i++) reportFlag(`feature-flag-with-a-long-name-${i}`, 'variant-value-that-is-long-enough', 'posthog');
      res.end('ok');
    })
  );
  try {
    const response = await fetch(app.url);
    const raw = response.headers.get(FLAG_HEADER);
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 4096);
    assert.equal(response.headers.get('x-testchimp-flags-truncated'), '1');
    const kept = decodeFlagHeader(raw);
    assert.ok(kept.length > 0 && kept.length < 400);
    assert.equal(kept[0].k, 'feature-flag-with-a-long-name-0');
  } finally {
    await app.close();
  }
});

// ---- generic wrapper ------------------------------------------------------

test('withFlagCollection: a Fetch Response keeps its status and body and gains the header', async () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { withFlagCollection, reportFlag } = server();
  const handler = withFlagCollection(async () => {
    reportFlag('route-flag', 'v', 'openfeature');
    return new Response('created', { status: 201, headers: { 'content-type': 'text/plain' } });
  });
  const response = await handler();
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('content-type'), 'text/plain');
  assert.equal(await response.text(), 'created');
  assert.deepEqual(entriesOf(response.headers.get(FLAG_HEADER)), ['route-flag=v@openfeature']);
});

test('withFlagCollection: a (req, res) handler gets the header on its response', async () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { withFlagCollection, reportFlag } = server();
  const handler = withFlagCollection(async (req, res) => {
    reportFlag('pages-flag', 'a', 'posthog');
    await delay(5);
    res.end('done');
  });
  const app = await listen((req, res) => handler(req, res));
  try {
    const response = await fetch(app.url);
    assert.equal(await response.text(), 'done');
    assert.deepEqual(entriesOf(response.headers.get(FLAG_HEADER)), ['pages-flag=a@posthog']);
  } finally {
    await app.close();
  }
});

// ---- Fastify --------------------------------------------------------------

test('fastifyFlagCollection: onRequest collects, onSend adds the header, and the plugin is not encapsulated', () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { fastifyFlagCollection, reportFlag } = server();
  const hooks = {};
  const fastify = {
    addHook(name, fn) {
      (hooks[name] ||= []).push(fn);
    },
  };
  let registered = false;
  fastifyFlagCollection(fastify, {}, () => {
    registered = true;
  });
  assert.equal(registered, true);
  assert.equal(fastifyFlagCollection[Symbol.for('skip-override')], true);

  const request = { raw: {} };
  const sent = {};
  const reply = {
    header(name, value) {
      sent[name] = value;
    },
  };
  // The route handler runs inside the onRequest continuation.
  hooks.onRequest[0](request, reply, () => {
    reportFlag('fastify-flag', 'yes', 'launchdarkly');
  });
  let payloadOut;
  hooks.onSend[0](request, reply, 'payload', (err, payload) => {
    payloadOut = payload;
  });
  assert.equal(payloadOut, 'payload');
  assert.deepEqual(entriesOf(sent[FLAG_HEADER]), ['fastify-flag=yes@launchdarkly']);
});

test('fastifyFlagCollection: inactive, onSend adds no header', () => {
  const { fastifyFlagCollection } = server();
  const hooks = {};
  fastifyFlagCollection({ addHook: (name, fn) => (hooks[name] ||= []).push(fn) }, {}, () => {});
  const sent = {};
  const reply = { header: (n, v) => (sent[n] = v) };
  const request = { raw: {} };
  let ran = false;
  hooks.onRequest[0](request, reply, () => (ran = true));
  hooks.onSend[0](request, reply, 'p', () => {});
  assert.equal(ran, true);
  assert.deepEqual(sent, {});
});

// ---- OpenFeature (server) -------------------------------------------------

test('OpenFeature server hook records variant or value within a request', async () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { createOpenFeatureServerHook } = server();
  const hook = createOpenFeatureServerHook();
  const entries = await collectWithin(() => {
    hook.after({ flagKey: 'of-variant' }, { variant: 'v2', value: 'x' });
    hook.after({ flagKey: 'of-value' }, { value: 7 });
  });
  assert.deepEqual(entries, ['of-value=7@openfeature', 'of-variant=v2@openfeature']);
});

// ---- LaunchDarkly Node ----------------------------------------------------

test('LaunchDarkly Node: adds one hook, returns data unchanged, and records the detail value', async () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { instrumentLaunchDarklyNode } = server();
  const client = {
    hooks: [],
    addHook(hook) {
      this.hooks.push(hook);
    },
  };
  instrumentLaunchDarklyNode(client);
  instrumentLaunchDarklyNode(client);
  assert.equal(client.hooks.length, 1);
  const hook = client.hooks[0];
  assert.equal(hook.getMetadata().name, 'testchimp-flags');

  const data = { marker: 1 };
  const entries = await collectWithin(() => {
    assert.equal(hook.afterEvaluation({ flagKey: 'pricing-v2' }, data, { value: 'gold' }), data);
  });
  assert.deepEqual(entries, ['pricing-v2=gold@launchdarkly']);
});

test('LaunchDarkly Node: a client without addHook (older SDK) is left alone', () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { instrumentLaunchDarklyNode } = server();
  const client = { variation() {} };
  assert.equal(instrumentLaunchDarklyNode(client), client);
});

// ---- PostHog Node ---------------------------------------------------------

test('PostHog Node: getFeatureFlag, isFeatureEnabled and evaluateFlags snapshots are recorded, values pass through', async () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { instrumentPostHogNode } = server();
  const client = {
    async getFeatureFlag(key) {
      return key === 'btn' ? 'red' : undefined;
    },
    async isFeatureEnabled() {
      return true;
    },
    async evaluateFlags() {
      return {
        getFlag: (key) => (key === 'btn2' ? 'blue' : undefined),
        isEnabled: () => false,
      };
    },
  };
  assert.equal(instrumentPostHogNode(client), client);
  const entries = await collectWithin(async () => {
    assert.equal(await client.getFeatureFlag('btn', 'user-1'), 'red');
    assert.equal(await client.isFeatureEnabled('new-nav', 'user-1'), true);
    const snapshot = await client.evaluateFlags('user-1');
    assert.equal(snapshot.getFlag('btn2'), 'blue');
    assert.equal(snapshot.isEnabled('off-flag'), false);
    assert.equal(await client.getFeatureFlag('missing', 'user-1'), undefined);
  });
  assert.deepEqual(entries, [
    'btn2=blue@posthog',
    'btn=red@posthog',
    'new-nav=true@posthog',
    'off-flag=false@posthog',
  ]);
});

test('PostHog Node: snapshot isEnabled reports the served variant of a multivariate flag, not just true', async () => {
  process.env.TESTCHIMP_FLAG_ECHO = '1';
  const { instrumentPostHogNode } = server();
  const client = {
    async evaluateFlags() {
      return {
        _flags: { theme: { enabled: true, variant: 'dark' }, beta: { enabled: true } },
        getFlag: () => undefined,
        isEnabled: () => true,
      };
    },
  };
  instrumentPostHogNode(client);
  const entries = await collectWithin(async () => {
    const snapshot = await client.evaluateFlags('user-1');
    assert.equal(snapshot.isEnabled('theme'), true, 'the caller still gets a boolean');
    assert.equal(snapshot.isEnabled('beta'), true);
  });
  assert.deepEqual(entries, ['beta=true@posthog', 'theme=dark@posthog']);
});

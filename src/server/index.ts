/**
 * `@testchimp/flags/server`: echo the flag arms a request evaluated back to the test in a response header.
 *
 * Activation: nothing happens unless `TESTCHIMP_FLAG_ECHO=1` (or `true`) is set in the process env. Set it only in
 * test environments. Prod never sets it, so no header is ever added and no request state is kept.
 *
 * Collection is per request, through AsyncLocalStorage, so concurrent requests never see each other's flags.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { FlagCollector, flagResponseHeaders, UNKNOWN_PROVIDER } from '../shared/header';
import { normalizeVariant } from '../shared/variant';
import { openFeatureHook } from '../shared/openfeature';
import { collectorStorage } from './als';

/** True when `TESTCHIMP_FLAG_ECHO` is 1 or true. */
export function isEchoActive(): boolean {
  const raw = (typeof process !== 'undefined' ? process.env.TESTCHIMP_FLAG_ECHO : undefined) ?? '';
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'true';
}

/**
 * Low-level: record one evaluation in the current request's collector. Does nothing outside a request or when
 * echo is off. `variant` is normalized (booleans become "true"/"false", objects JSON).
 */
export function reportFlag(flagKey: string, variant: unknown, providerId: string = UNKNOWN_PROVIDER): void {
  try {
    if (!flagKey || !isEchoActive()) return;
    const collector = collectorStorage().getStore();
    if (!collector) return;
    const v = normalizeVariant(variant);
    if (v === undefined) return;
    collector.add(flagKey, v, providerId);
  } catch {
    /* reporting must never affect the response */
  }
}

/** Responses whose writeHead is already wrapped. */
const wrappedResponses = new WeakSet<object>();

function applyFlagHeaders(res: ServerResponse, collector: FlagCollector): void {
  if (res.headersSent) return;
  const headers = flagResponseHeaders(collector);
  if (!headers) return;
  for (const [name, value] of Object.entries(headers)) {
    res.setHeader(name, value);
  }
}

/**
 * Node sends headers at the first write or at end(). Both go through writeHead, so the header is added there,
 * after the handler has finished evaluating flags for that request.
 */
function attachHeaderWriter(res: ServerResponse, collector: FlagCollector): void {
  if (wrappedResponses.has(res)) return;
  wrappedResponses.add(res);
  const originalWriteHead = res.writeHead;
  res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    applyFlagHeaders(this, collector);
    return (originalWriteHead as (...a: unknown[]) => ServerResponse).apply(this, args);
  } as ServerResponse['writeHead'];
}

/**
 * Express and Connect middleware:
 *   app.use(flagCollectionMiddleware());
 * Register it before the routes whose flags you want echoed.
 */
export function flagCollectionMiddleware() {
  return function testchimpFlagCollection(_req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void): void {
    if (!isEchoActive()) {
      next();
      return;
    }
    const collector = new FlagCollector();
    attachHeaderWriter(res, collector);
    collectorStorage().run(collector, () => next());
  };
}

interface FastifyRequestLike {
  raw: object;
}

interface FastifyReplyLike {
  header: (name: string, value: string) => unknown;
}

interface FastifyInstanceLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addHook: (name: string, hook: (...args: any[]) => void) => unknown;
}

const fastifyCollectors = new WeakMap<object, FlagCollector>();

/**
 * Fastify plugin: `await app.register(fastifyFlagCollection)`. It is not encapsulated (like fastify-plugin), so
 * its hooks apply to every route.
 */
export function fastifyFlagCollection(fastify: FastifyInstanceLike, _opts: unknown, done: (err?: Error) => void): void {
  fastify.addHook('onRequest', (request: FastifyRequestLike, _reply: unknown, hookDone: (err?: Error) => void) => {
    if (!isEchoActive()) {
      hookDone();
      return;
    }
    const collector = new FlagCollector();
    fastifyCollectors.set(request.raw, collector);
    collectorStorage().run(collector, () => hookDone());
  });
  fastify.addHook(
    'onSend',
    (
      request: FastifyRequestLike,
      reply: FastifyReplyLike,
      payload: unknown,
      hookDone: (err: Error | null, payload?: unknown) => void
    ) => {
      const collector = fastifyCollectors.get(request.raw);
      const headers = collector ? flagResponseHeaders(collector) : undefined;
      if (headers) {
        for (const [name, value] of Object.entries(headers)) reply.header(name, value);
      }
      hookDone(null, payload);
    }
  );
  done();
}
// Mark as not encapsulated, the same flag fastify-plugin sets, so the hooks above apply to all routes.
(fastifyFlagCollection as unknown as Record<symbol, boolean>)[Symbol.for('skip-override')] = true;

function findServerResponse(args: unknown[]): ServerResponse | undefined {
  const candidate = args[1] as Partial<ServerResponse> | undefined;
  if (candidate && typeof candidate.setHeader === 'function' && typeof candidate.writeHead === 'function') {
    return candidate as ServerResponse;
  }
  return undefined;
}

function withResponseHeaders(response: Response, collector: FlagCollector): Response {
  const headers = flagResponseHeaders(collector);
  if (!headers) return response;
  const next = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  for (const [name, value] of Object.entries(headers)) next.headers.set(name, value);
  return next;
}

/**
 * Generic wrapper for any handler. It covers Next.js App Router route handlers (they return a `Response`) and
 * Pages-style or raw Node handlers that take `(req, res)` and write to `res`.
 *
 *   export const GET = withFlagCollection(async (request: Request) => Response.json(...));
 */
export function withFlagCollection<A extends unknown[], R>(
  handler: (...args: A) => R | Promise<R>
): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    if (!isEchoActive()) return handler(...args);
    const collector = new FlagCollector();
    const res = findServerResponse(args);
    if (res) attachHeaderWriter(res, collector);
    const result = (await collectorStorage().run(collector, () => handler(...args))) as R;
    if (typeof Response !== 'undefined' && result instanceof Response) {
      return withResponseHeaders(result, collector) as R;
    }
    return result;
  };
}

// ---- OpenFeature ----------------------------------------------------------

/**
 * OpenFeature server SDK hook: `OpenFeature.setProvider(...)` then `OpenFeature.addHooks(createOpenFeatureServerHook())`.
 */
export function createOpenFeatureServerHook() {
  return openFeatureHook(reportFlag);
}

// ---- LaunchDarkly Node ----------------------------------------------------

const instrumentedClients = new WeakSet<object>();

interface LaunchDarklyNodeHookLike {
  getMetadata: () => { name: string };
  afterEvaluation: (hookContext: { flagKey?: string }, data: unknown, detail: { value?: unknown } | undefined) => unknown;
}

function launchDarklyNodeHook(): LaunchDarklyNodeHookLike {
  return {
    getMetadata: () => ({ name: 'testchimp-flags' }),
    afterEvaluation(hookContext, data, detail) {
      if (hookContext?.flagKey) reportFlag(hookContext.flagKey, detail?.value, 'launchdarkly');
      return data;
    },
  };
}

/**
 * LaunchDarkly Node SDK (v9.3+). Adds a hook that records every variation result. Call it once, after
 * `init(...)`. Older SDKs without `addHook` are left alone.
 */
export function instrumentLaunchDarklyNode<T extends object>(client: T): T {
  if (!isEchoActive() || instrumentedClients.has(client)) return client;
  const addHook = (client as { addHook?: (hook: unknown) => void }).addHook;
  if (typeof addHook !== 'function') return client;
  instrumentedClients.add(client);
  addHook.call(client, launchDarklyNodeHook());
  return client;
}

// ---- PostHog Node ---------------------------------------------------------

type AnyFn = (...args: unknown[]) => unknown;

/**
 * Wrap a method so `after(args, value)` runs with its result. A promise result is awaited first. The result the
 * caller gets is unchanged.
 */
function wrapMethod(target: object, name: string, after: (args: unknown[], value: unknown) => void): void {
  const holder = target as Record<string, unknown>;
  const original = holder[name];
  if (typeof original !== 'function') return;
  const fn = original as AnyFn;
  try {
    holder[name] = function (this: unknown, ...args: unknown[]) {
      const result = fn.apply(this, args);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        return (result as Promise<unknown>).then((value) => {
          after(args, value);
          return value;
        });
      }
      after(args, result);
      return result;
    };
  } catch {
    /* a frozen or read-only object is left as it is */
  }
}

/**
 * `isEnabled` answers true for any served variant of a multivariate flag. The snapshot (posthog-node 5.x and 6.x)
 * keeps the evaluated `{enabled, variant}` per key, so the served variant is reported when it is there. Calling
 * `getFlag` instead would log a second flag access in PostHog.
 */
function snapshotVariant(snapshot: object, key: unknown, enabled: unknown): unknown {
  if (enabled !== true || typeof key !== 'string') return enabled;
  try {
    const flags = (snapshot as { _flags?: Record<string, { variant?: unknown } | undefined> })._flags;
    const variant = flags?.[key]?.variant;
    return typeof variant === 'string' && variant ? variant : enabled;
  } catch {
    return enabled;
  }
}

/**
 * PostHog Node SDK. Wraps `getFeatureFlag`, `isFeatureEnabled` and `evaluateFlags` (including the `getFlag` and
 * `isEnabled` methods of the snapshot it returns). Call it once after creating the client.
 */
export function instrumentPostHogNode<T extends object>(client: T): T {
  if (!isEchoActive() || instrumentedClients.has(client)) return client;
  instrumentedClients.add(client);
  const recordFirstArg = (args: unknown[], value: unknown) => {
    if (typeof args[0] === 'string') reportFlag(args[0], value, 'posthog');
  };
  wrapMethod(client, 'getFeatureFlag', recordFirstArg);
  wrapMethod(client, 'isFeatureEnabled', recordFirstArg);
  wrapMethod(client, 'evaluateFlags', (_args, snapshot) => {
    if (snapshot && typeof snapshot === 'object') {
      wrapMethod(snapshot, 'getFlag', recordFirstArg);
      wrapMethod(snapshot, 'isEnabled', (args, value) => recordFirstArg(args, snapshotVariant(snapshot, args[0], value)));
    }
  });
  return client;
}

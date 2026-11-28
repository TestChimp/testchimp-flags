import { AsyncLocalStorage } from 'node:async_hooks';
import type { FlagCollector } from '../shared/header';

/**
 * The request-scoped collector. It lives on globalThis under a Symbol.for key, so that two copies of this
 * package in one process (for example a bundled and an installed copy) share one store.
 */
const STORE_KEY = Symbol.for('@testchimp/flags:collector-store');

export function collectorStorage(): AsyncLocalStorage<FlagCollector> {
  const g = globalThis as unknown as Record<symbol, AsyncLocalStorage<FlagCollector> | undefined>;
  let store = g[STORE_KEY];
  if (!store) {
    store = new AsyncLocalStorage<FlagCollector>();
    g[STORE_KEY] = store;
  }
  return store;
}

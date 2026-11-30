import { loadConfig, type WebConfig } from '@codingcode/infra';
import { createDeepSeekWebProviders } from './providers/deepseek-api.js';
import { createHttpFetchProvider } from './providers/http-fetch.js';
import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
} from './types.js';

const MAX_CONCURRENT_SEARCHES = 3;

function createSemaphore(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];

  async function run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw signal.reason ?? new Error('Aborted');
    if (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = queue.indexOf(grant);
          if (idx !== -1) queue.splice(idx, 1);
          reject(signal.reason ?? new Error('Aborted'));
        };
        const grant = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        queue.push(grant);
      });
    }
    active++;
    try {
      return await task();
    } finally {
      active--;
      const next = queue.shift();
      if (next) next();
    }
  }

  return { run };
}

const searchSemaphore = createSemaphore(MAX_CONCURRENT_SEARCHES);

export interface WebService {
  readonly searchProvider: WebSearchProvider;
  readonly fetchProvider: WebFetchProvider;
  search(req: WebSearchRequest): Promise<WebSearchResult[]>;
  fetch(req: WebFetchRequest): Promise<WebFetchResult>;
}

export function createWebService(webConfig?: WebConfig): WebService {
  const cfg = webConfig ?? loadConfig().web;
  const deepseek = createDeepSeekWebProviders(cfg.deepseek);
  const httpFetch = createHttpFetchProvider();

  const searchProvider: WebSearchProvider = deepseek.searchProvider;
  const fetchProvider: WebFetchProvider =
    cfg.fetchProvider === 'deepseek' ? deepseek.fetchProvider : httpFetch;

  return {
    searchProvider,
    fetchProvider,
    search: (req) => searchSemaphore.run(req.signal, () => searchProvider.search(req)),
    fetch: (req) => fetchProvider.fetch(req),
  };
}

export function combineSignals(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, timeoutController.signal])
    : timeoutController.signal;
  return {
    signal,
    dispose: () => clearTimeout(timer),
  };
}

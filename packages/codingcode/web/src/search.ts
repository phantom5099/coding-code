import { z } from 'zod';
import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool } from '@codingcode/tool';
import { assertNetworkTarget } from '@codingcode/sandbox';
import { combineSignals, createWebService } from './service.js';

const SEARCH_TIMEOUT_MS = 20_000;

function matchesDomainFilter(
  rawUrl: string,
  allowed?: readonly string[],
  blocked?: readonly string[]
): boolean {
  let host = '';
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return true;
  }
  const matchDomain = (d: string) => {
    const norm = d.trim().toLowerCase().replace(/^\.+/, '');
    return Boolean(norm) && (host === norm || host.endsWith(`.${norm}`));
  };
  if (blocked && blocked.length > 0 && blocked.some(matchDomain)) return false;
  if (allowed && allowed.length > 0 && !allowed.some(matchDomain)) return false;
  return true;
}

export const webSearchTool = defineTool({
  name: 'web_search',
  concurrencySafe: true,
  compactable: true,
  includeInMemory: true,
  approval: { action: 'network', requiresConfirmation: true },
  describeOperation: () => {
    try {
      const { searchProvider } = createWebService();
      const hosts = [...new Set(searchProvider.allowedTargets.map((t) => t.host))];
      const ports = [...new Set(searchProvider.allowedTargets.map((t) => t.port))];
      return {
        action: 'network',
        requiresConfirmation: true,
        network: { hosts, ports },
      };
    } catch {
      return { action: 'network', requiresConfirmation: true, dangerous: ['network_unrestricted'] };
    }
  },
  description:
    'Search the web via the configured provider (auto/OpenAI/Tavily/Brave/DeepSeek) and return structured titles, URLs, and snippets.',
  parameters: z.object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .describe('The search query string'),
    max_results: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(8)
      .describe('Maximum number of results to return'),
    allowed_domains: z
      .array(z.string())
      .optional()
      .describe('Optional list of domains to restrict results to'),
    blocked_domains: z
      .array(z.string())
      .optional()
      .describe('Optional list of domains to exclude from results'),
  }),
  execute: ({ query, max_results, allowed_domains, blocked_domains }, ctx) =>
    Effect.gen(function* () {
      if (!ctx?.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_NETWORK_DENIED', 'web_search requires a sandbox policy')
        );
      }

      const web = yield* Effect.try({
        try: () => createWebService(),
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('web_search', e)),
      });

      yield* Effect.try({
        try: () => {
          for (const target of web.searchProvider.allowedTargets) {
            const scheme = target.port === 443 ? 'https' : 'http';
            assertNetworkTarget(ctx.sandboxPolicy!, `${scheme}://${target.host}:${target.port}/`);
          }
        },
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('web_search', e)),
      });

      const { signal, dispose } = combineSignals(ctx.signal, SEARCH_TIMEOUT_MS);
      const rawResults = yield* Effect.tryPromise({
        try: () => web.search({ query, maxResults: max_results, signal }),
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('web_search', e)),
      }).pipe(Effect.ensuring(Effect.sync(dispose)));

      const results = rawResults
        .filter((r) => matchesDomainFilter(r.url, allowed_domains, blocked_domains))
        .slice(0, max_results);

      if (results.length === 0) {
        return `No results found for "${query}".`;
      }

      return results
        .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet || '(no snippet)'}`)
        .join('\n\n');
    }),
});

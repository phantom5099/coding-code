import { z } from 'zod';
import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool } from '@codingcode/tool';
import { assertNetworkTarget } from '@codingcode/sandbox';
import { combineSignals, createWebService } from './service.js';

const SEARCH_TIMEOUT_MS = 20_000;

export const webSearchTool = defineTool({
  name: 'web_search',
  concurrencySafe: true,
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
    'Search the web via the configured search provider and return structured titles, URLs, and summaries.',
  parameters: z.object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .describe('The search query string (1-128 characters)'),
    max_results: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(8)
      .describe('Maximum number of results to return'),
  }),
  execute: ({ query, max_results }, ctx) =>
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
      const results = yield* Effect.tryPromise({
        try: () => web.search({ query, maxResults: max_results, signal }),
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('web_search', e)),
      }).pipe(Effect.ensuring(Effect.sync(dispose)));

      if (results.length === 0) {
        return `No results found for "${query}".`;
      }

      return results
        .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet || '(no snippet)'}`)
        .join('\n\n');
    }),
});

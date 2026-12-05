import { z } from 'zod';
import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool } from '@codingcode/tool';
import { assertNetworkTarget, parseNetworkTarget } from '@codingcode/sandbox';
import { combineSignals, createWebService } from './service.js';

const FETCH_TIMEOUT_MS = 20_000;

export const webFetchTool = defineTool({
  name: 'fetch_url',
  concurrencySafe: true,
  compactable: true,
  includeInMemory: true,
  approval: { action: 'network', requiresConfirmation: true },
  describeOperation: (args) => {
    try {
      const { fetchProvider } = createWebService();
      if (fetchProvider.allowedTargets.length > 0) {
        return {
          action: 'network',
          requiresConfirmation: true,
          network: {
            hosts: [...new Set(fetchProvider.allowedTargets.map((t) => t.host))],
            ports: [...new Set(fetchProvider.allowedTargets.map((t) => t.port))],
          },
        };
      }
      const target = parseNetworkTarget(args.url ?? '');
      return {
        action: 'network',
        requiresConfirmation: true,
        network: { hosts: [target.host], ports: [target.port] },
      };
    } catch {
      return { action: 'network', requiresConfirmation: true, dangerous: ['network_unrestricted'] };
    }
  },
  description:
    'Fetch an HTTP(S) URL and extract clean Markdown from HTML (via Readability + Turndown) or return plain text/JSON.',
  parameters: z.object({
    url: z.string().url().describe('The URL to fetch (must be a valid absolute http/https URL)'),
    max_length: z
      .number()
      .int()
      .min(1)
      .max(500_000)
      .default(50_000)
      .describe('Maximum characters to return (default 50k, max 500k)'),
  }),
  execute: ({ url, max_length }, ctx) =>
    Effect.gen(function* () {
      if (!ctx?.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_NETWORK_DENIED', 'fetch_url requires a sandbox policy')
        );
      }

      const web = yield* Effect.try({
        try: () => createWebService(),
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('fetch_url', e)),
      });

      yield* Effect.try({
        try: () => {
          if (web.fetchProvider.allowedTargets.length > 0) {
            for (const target of web.fetchProvider.allowedTargets) {
              const scheme = target.port === 443 ? 'https' : 'http';
              assertNetworkTarget(ctx.sandboxPolicy!, `${scheme}://${target.host}:${target.port}/`);
            }
          } else {
            assertNetworkTarget(ctx.sandboxPolicy!, url);
          }
        },
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('fetch_url', e)),
      });

      const { signal, dispose } = combineSignals(ctx.signal, FETCH_TIMEOUT_MS);
      const res = yield* Effect.tryPromise({
        try: () =>
          web.fetch({
            url,
            maxLength: max_length,
            signal,
            sandboxPolicy: ctx.sandboxPolicy!,
          }),
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('fetch_url', e)),
      }).pipe(Effect.ensuring(Effect.sync(dispose)));

      const body = res.truncated
        ? `${res.content}\n\n... (truncated, original ${res.originalLength} chars, showing first ${max_length})`
        : res.content;

      return [
        `URL: ${res.url}`,
        res.title ? `Title: ${res.title}` : '',
        res.status ? `Status: ${res.status}` : '',
        res.contentType ? `Content-Type: ${res.contentType}` : '',
        `Size: ${res.originalLength} chars`,
        '---',
        body,
      ]
        .filter(Boolean)
        .join('\n');
    }),
});

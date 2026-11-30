import { AgentError } from '@codingcode/util';
import { parseNetworkTarget } from '@codingcode/sandbox';
import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
} from '../types.js';

export interface DeepSeekWebApiOptions {
  readonly baseUrl: string;
  readonly apiKeyEnv: string;
}

interface DeepSeekSearchApiItem {
  readonly title?: unknown;
  readonly url?: unknown;
  readonly summary?: unknown;
  readonly content?: unknown;
}

interface DeepSeekSearchApiResponse {
  readonly results?: readonly DeepSeekSearchApiItem[];
}

interface DeepSeekFetchApiResponse {
  readonly title?: unknown;
  readonly content?: unknown;
}

function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, '');
}

function resolveApiKey(apiKeyEnv: string): string {
  const key = process.env[apiKeyEnv]?.trim();
  if (!key) {
    throw new AgentError(
      'CONFIG_MISSING',
      `Web tool requires environment variable ${apiKeyEnv} to call DeepSeek Tools API`
    );
  }
  return key;
}

function validateFetchUrl(url: string): void {
  if (!url || url.length > 8192) {
    throw AgentError.invalidInput('fetch_url url must be 1 to 8192 characters');
  }
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw AgentError.invalidInput('fetch_url only supports http and https URLs');
  }
  if (parsed.username || parsed.password) {
    throw AgentError.invalidInput('fetch_url does not allow embedded credentials in URL');
  }
}

export function createDeepSeekWebProviders(opts: DeepSeekWebApiOptions): {
  readonly searchProvider: WebSearchProvider;
  readonly fetchProvider: WebFetchProvider;
} {
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  const target = parseNetworkTarget(baseUrl);
  const allowedTargets = [target] as const;

  const searchProvider: WebSearchProvider = {
    id: 'deepseek',
    allowedTargets,
    async search(req: WebSearchRequest): Promise<WebSearchResult[]> {
      const trimmed = req.query.trim();
      if (!trimmed || trimmed.length > 128) {
        throw AgentError.invalidInput('web_search query must be 1 to 128 non-whitespace characters');
      }
      const apiKey = resolveApiKey(opts.apiKeyEnv);
      const count = Math.min(50, Math.max(1, req.maxResults));

      const response = await fetch(`${baseUrl}/search`, {
        method: 'POST',
        signal: req.signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: trimmed, count }),
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw new AgentError(
          'TOOL_EXECUTION_FAILED',
          `DeepSeek Search API HTTP ${response.status}: ${bodyText.slice(0, 300) || response.statusText}`
        );
      }

      const data = (await response.json()) as DeepSeekSearchApiResponse;
      const items = Array.isArray(data.results) ? data.results : [];
      const results: WebSearchResult[] = [];
      for (const item of items) {
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        const url = typeof item.url === 'string' ? item.url.trim() : '';
        const summary = typeof item.summary === 'string' ? item.summary.trim() : '';
        const content = typeof item.content === 'string' ? item.content.trim() : undefined;
        if (!title || !url) continue;
        results.push({
          title,
          url,
          snippet: summary || content?.slice(0, 300) || '',
          ...(content ? { content } : {}),
        });
      }
      return results;
    },
  };

  const fetchProvider: WebFetchProvider = {
    id: 'deepseek',
    allowedTargets,
    async fetch(req: WebFetchRequest): Promise<WebFetchResult> {
      validateFetchUrl(req.url);
      const apiKey = resolveApiKey(opts.apiKeyEnv);

      const response = await fetch(`${baseUrl}/fetch`, {
        method: 'POST',
        signal: req.signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ url: req.url }),
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw new AgentError(
          'TOOL_EXECUTION_FAILED',
          `DeepSeek Fetch API HTTP ${response.status}: ${bodyText.slice(0, 300) || response.statusText}`
        );
      }

      const data = (await response.json()) as DeepSeekFetchApiResponse;
      const title = typeof data.title === 'string' ? data.title.trim() : '';
      const rawContent = typeof data.content === 'string' ? data.content : '';
      const truncated = rawContent.length > req.maxLength;
      const content = truncated ? rawContent.slice(0, req.maxLength) : rawContent;

      return {
        url: req.url,
        ...(title ? { title } : {}),
        contentType: 'text/markdown',
        content,
        truncated,
        originalLength: rawContent.length,
      };
    },
  };

  return { searchProvider, fetchProvider };
}

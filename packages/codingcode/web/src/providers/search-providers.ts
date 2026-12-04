import { AgentError } from '@codingcode/util';
import { parseNetworkTarget } from '@codingcode/sandbox';
import type {
  WebBraveConfig,
  WebOpenAIConfig,
  WebTavilyConfig,
} from '@codingcode/infra';
import type { WebSearchProvider, WebSearchRequest, WebSearchResult } from '../types.js';

function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, '');
}

function requireKey(envName: string, label: string): string {
  const key = process.env[envName]?.trim();
  if (!key) {
    throw new AgentError(
      'CONFIG_MISSING',
      `web_search (${label}) requires environment variable ${envName}`
    );
  }
  return key;
}

export function createTavilySearchProvider(cfg: WebTavilyConfig): WebSearchProvider {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl);
  const target = parseNetworkTarget(baseUrl);
  return {
    id: 'tavily',
    allowedTargets: [target],
    async search(req: WebSearchRequest): Promise<WebSearchResult[]> {
      const apiKey = requireKey(cfg.apiKeyEnv, 'Tavily');
      const response = await fetch(`${baseUrl}/search`, {
        method: 'POST',
        signal: req.signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: req.query.trim(),
          max_results: Math.min(20, Math.max(1, req.maxResults)),
          search_depth: 'basic',
        }),
      });
      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new AgentError(
          'TOOL_EXECUTION_FAILED',
          `Tavily Search HTTP ${response.status}: ${errBody.slice(0, 300) || response.statusText}`
        );
      }
      const data = (await response.json()) as {
        results?: ReadonlyArray<{ title?: unknown; url?: unknown; content?: unknown }>;
      };
      const out: WebSearchResult[] = [];
      for (const item of data.results ?? []) {
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        const url = typeof item.url === 'string' ? item.url.trim() : '';
        const snippet = typeof item.content === 'string' ? item.content.trim() : '';
        if (!title || !url) continue;
        out.push({ title, url, snippet });
      }
      return out;
    },
  };
}

export function createBraveSearchProvider(cfg: WebBraveConfig): WebSearchProvider {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl);
  const target = parseNetworkTarget(baseUrl);
  return {
    id: 'brave',
    allowedTargets: [target],
    async search(req: WebSearchRequest): Promise<WebSearchResult[]> {
      const apiKey = requireKey(cfg.apiKeyEnv, 'Brave');
      const params = new URLSearchParams({
        q: req.query.trim(),
        count: String(Math.min(20, Math.max(1, req.maxResults))),
      });
      const response = await fetch(`${baseUrl}/res/v1/web/search?${params.toString()}`, {
        method: 'GET',
        signal: req.signal,
        headers: {
          Accept: 'application/json',
          'X-Subscription-Token': apiKey,
        },
      });
      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new AgentError(
          'TOOL_EXECUTION_FAILED',
          `Brave Search HTTP ${response.status}: ${errBody.slice(0, 300) || response.statusText}`
        );
      }
      const data = (await response.json()) as {
        web?: {
          results?: ReadonlyArray<{ title?: unknown; url?: unknown; description?: unknown }>;
        };
      };
      const out: WebSearchResult[] = [];
      for (const item of data.web?.results ?? []) {
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        const url = typeof item.url === 'string' ? item.url.trim() : '';
        const snippet = typeof item.description === 'string' ? item.description.trim() : '';
        if (!title || !url) continue;
        out.push({ title, url, snippet });
      }
      return out;
    },
  };
}

export function createOpenAISearchProvider(cfg: WebOpenAIConfig): WebSearchProvider {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl);
  const target = parseNetworkTarget(baseUrl);
  return {
    id: 'openai',
    allowedTargets: [target],
    async search(req: WebSearchRequest): Promise<WebSearchResult[]> {
      const apiKey = requireKey(cfg.apiKeyEnv, 'OpenAI');
      const response = await fetch(`${baseUrl}/responses`, {
        method: 'POST',
        signal: req.signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: cfg.model || 'gpt-4o-mini',
          tools: [{ type: 'web_search_preview' }],
          input: `Search the web and list up to ${req.maxResults} authoritative sources with concise summaries for: ${req.query.trim()}`,
        }),
      });
      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new AgentError(
          'TOOL_EXECUTION_FAILED',
          `OpenAI Web Search HTTP ${response.status}: ${errBody.slice(0, 300) || response.statusText}`
        );
      }
      const data = (await response.json()) as {
        output?: ReadonlyArray<{
          type?: string;
          content?: ReadonlyArray<{
            type?: string;
            text?: string;
            annotations?: ReadonlyArray<{
              type?: string;
              title?: string;
              url?: string;
              start_index?: number;
              end_index?: number;
            }>;
          }>;
        }>;
      };

      const seenUrls = new Set<string>();
      const out: WebSearchResult[] = [];
      let fullText = '';

      for (const item of data.output ?? []) {
        if (item.type !== 'message') continue;
        for (const block of item.content ?? []) {
          if (typeof block.text === 'string') fullText += `${block.text}\n`;
          for (const ann of block.annotations ?? []) {
            if (ann.type === 'url_citation' && ann.url && !seenUrls.has(ann.url)) {
              seenUrls.add(ann.url);
              out.push({
                title: ann.title?.trim() || ann.url,
                url: ann.url,
                snippet: typeof block.text === 'string' ? block.text.slice(0, 280).trim() : '',
              });
            }
          }
        }
      }

      if (out.length === 0 && fullText.trim()) {
        out.push({
          title: `Search summary for "${req.query.trim()}"`,
          url: 'https://api.openai.com/v1/responses',
          snippet: fullText.trim().slice(0, 1200),
        });
      }
      return out.slice(0, req.maxResults);
    },
  };
}

import { AgentError } from '@codingcode/util';
import { assertNetworkTarget } from '@codingcode/sandbox';
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '../types.js';

export function createHttpFetchProvider(): WebFetchProvider {
  return {
    id: 'http',
    allowedTargets: [],
    async fetch(req: WebFetchRequest): Promise<WebFetchResult> {
      const parsed = new URL(req.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw AgentError.invalidInput('fetch_url only supports http and https URLs');
      }
      if (parsed.username || parsed.password) {
        throw AgentError.invalidInput('fetch_url does not allow embedded credentials in URL');
      }

      assertNetworkTarget(req.sandboxPolicy, req.url);

      const response = await fetch(req.url, {
        signal: req.signal,
        headers: {
          'User-Agent': 'coding-agent/1.0',
          Accept: 'text/html,application/json,text/plain,*/*',
        },
        redirect: 'follow',
      });

      assertNetworkTarget(req.sandboxPolicy, response.url);

      if (!response.ok) {
        throw new AgentError(
          'TOOL_EXECUTION_FAILED',
          `HTTP ${response.status} ${response.statusText}: Failed to fetch ${req.url}`
        );
      }

      const contentType = response.headers.get('content-type') || '';
      const text = await response.text();
      const truncated = text.length > req.maxLength;
      const content = truncated ? text.slice(0, req.maxLength) : text;

      return {
        url: req.url,
        status: `${response.status} ${response.statusText}`,
        contentType,
        content,
        truncated,
        originalLength: text.length,
      };
    },
  };
}

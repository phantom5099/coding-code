import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { AgentError } from '@codingcode/util';
import { assertNetworkTarget } from '@codingcode/sandbox';
import { assertPublicUrlAndDns } from '../ssrf.js';
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '../types.js';

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function createMarkdownConverter(): TurndownService {
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  });
  service.use(gfm);
  service.remove(['script', 'style', 'noscript', 'iframe']);
  return service;
}

function htmlToMarkdown(rawHtml: string, url: string): { title?: string; markdown: string } {
  const { document } = parseHTML(rawHtml);
  for (const svg of Array.from(document.querySelectorAll('svg'))) {
    svg.remove();
  }
  try {
    Object.defineProperty(document, 'documentURI', { value: url, configurable: true });
  } catch {
    // ignore readonly documentURI
  }

  const pageTitle = document.title?.trim() || undefined;
  let articleTitle: string | undefined;
  let contentHtml: string | undefined;

  try {
    const reader = new Readability(document.cloneNode(true) as unknown as Document);
    const parsed = reader.parse();
    if (parsed?.content && parsed.content.trim().length > 0) {
      articleTitle = parsed.title?.trim() || undefined;
      contentHtml = parsed.content;
    }
  } catch {
    // fallback to cleaned body
  }

  if (!contentHtml) {
    for (const tag of ['script', 'style', 'noscript', 'svg', 'iframe', 'nav', 'footer']) {
      for (const node of Array.from(document.querySelectorAll(tag))) {
        node.remove();
      }
    }
    contentHtml = document.body?.innerHTML || rawHtml;
  }

  const converter = createMarkdownConverter();
  const md = converter
    .turndown(contentHtml)
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const resolvedTitle = articleTitle || pageTitle;
  return {
    ...(resolvedTitle ? { title: resolvedTitle } : {}),
    markdown: md,
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return await response.text();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          const keep = value.byteLength - (total - maxBytes);
          if (keep > 0) chunks.push(value.subarray(0, keep));
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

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
      await assertPublicUrlAndDns(req.url);

      const response = await fetch(req.url, {
        signal: req.signal,
        headers: {
          'User-Agent': 'CodingCode/0.2 (+https://codingcode.local)',
          Accept:
            'text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.9, application/json;q=0.8, text/plain;q=0.7, */*;q=0.5',
        },
        redirect: 'follow',
      });

      if (response.url) {
        assertNetworkTarget(req.sandboxPolicy, response.url);
      }
      if (response.url && response.url !== req.url) {
        await assertPublicUrlAndDns(response.url);
      }

      if (!response.ok) {
        throw new AgentError(
          'TOOL_EXECUTION_FAILED',
          `HTTP ${response.status} ${response.statusText}: Failed to fetch ${req.url}`
        );
      }

      const rawContentType = (response.headers.get('content-type') || '').toLowerCase();
      const rawText = await readBoundedText(response, MAX_RESPONSE_BYTES);

      let finalText = rawText;
      let title: string | undefined;
      let contentType = rawContentType || 'text/plain';

      if (
        rawContentType.includes('text/html') ||
        rawContentType.includes('application/xhtml+xml')
      ) {
        const extracted = htmlToMarkdown(rawText, response.url || req.url);
        finalText = extracted.markdown || rawText;
        title = extracted.title;
        contentType = 'text/markdown (from html)';
      }

      const truncated = finalText.length > req.maxLength;
      const content = truncated ? finalText.slice(0, req.maxLength) : finalText;

      return {
        url: response.url || req.url,
        ...(title ? { title } : {}),
        status: `${response.status} ${response.statusText}`,
        contentType,
        content,
        truncated,
        originalLength: finalText.length,
      };
    },
  };
}

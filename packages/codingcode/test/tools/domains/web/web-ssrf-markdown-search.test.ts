import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Effect } from 'effect';
import { DEFAULT_WEB } from '@codingcode/infra';
import {
  assertPublicUrlAndDns,
  createHttpFetchProvider,
  createWebService,
  isPrivateOrMetadataIp,
  webSearchTool,
} from '@codingcode/web';
import { useTempHome } from '../../../helpers/temp-home.js';
import { testSandboxPolicy } from '../../../helpers/sandbox.js';

useTempHome('cc-test-web-home-');

const KEY_ENVS = [
  'TAVILY_API_KEY',
  'BRAVE_API_KEY',
  'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
] as const;

describe('web SSRF protection, HTML-to-Markdown extraction, and search routing', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of KEY_ENVS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of KEY_ENVS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    vi.restoreAllMocks();
  });

  it('blocks loopback, RFC1918 private, IPv6 local, and cloud metadata IPs before making HTTP requests', async () => {
    expect(isPrivateOrMetadataIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrMetadataIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrMetadataIp('10.1.2.3')).toBe(true);
    expect(isPrivateOrMetadataIp('172.16.5.4')).toBe(true);
    expect(isPrivateOrMetadataIp('192.168.0.10')).toBe(true);
    expect(isPrivateOrMetadataIp('::1')).toBe(true);
    expect(isPrivateOrMetadataIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrMetadataIp('93.184.216.34')).toBe(false);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const provider = createHttpFetchProvider();
    const policy = testSandboxPolicy(process.cwd(), 'unrestricted');

    for (const blockedUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:8080/internal',
      'http://localhost:3000/admin',
      'http://10.0.0.8/secret',
    ]) {
      await expect(
        provider.fetch({
          url: blockedUrl,
          maxLength: 5000,
          signal: new AbortController().signal,
          sandboxPolicy: policy,
        })
      ).rejects.toThrow(/Blocked fetch_url/);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    await expect(assertPublicUrlAndDns('http://metadata.google.internal/computeMetadata/v1/')).rejects.toThrow(
      /Blocked fetch_url/
    );
  });

  it('converts HTML responses into clean GFM Markdown with scripts stripped', async () => {
    const sampleHtml = [
      '<!doctype html><html><head><title>Raw Title</title><script>window.secret = 123;</script></head>',
      '<body><article><h1>Architecture Guide</h1>',
      '<p>Run <code>pnpm test</code> before release.</p>',
      '<table><thead><tr><th>Name</th><th>Status</th></tr></thead>',
      '<tbody><tr><td>core</td><td>ready</td></tr></tbody></table>',
      '</article></body></html>',
    ].join('');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(sampleHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    );

    const provider = createHttpFetchProvider();
    const res = await provider.fetch({
      url: 'https://93.184.216.34/guide',
      maxLength: 10_000,
      signal: new AbortController().signal,
      sandboxPolicy: testSandboxPolicy(process.cwd(), 'unrestricted'),
    });

    expect(res.contentType).toContain('text/markdown');
    expect(res.content).not.toContain('window.secret');
    expect(res.content).toContain('`pnpm test`');
    expect(res.content).toContain('| Name | Status |');
  });

  it('selects available search provider in auto mode and filters results by allowed/blocked domains', async () => {
    process.env.TAVILY_API_KEY = 'tvly-test-key';
    const tavilySvc = createWebService({ ...DEFAULT_WEB, searchProvider: 'auto' });
    expect(tavilySvc.searchProvider.id).toBe('tavily');

    delete process.env.TAVILY_API_KEY;
    process.env.BRAVE_API_KEY = 'brave-test-key';
    const braveSvc = createWebService({ ...DEFAULT_WEB, searchProvider: 'auto' });
    expect(braveSvc.searchProvider.id).toBe('brave');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          web: {
            results: [
              { title: 'Official Docs', url: 'https://docs.example.com/intro', description: 'keep' },
              { title: 'Spam Mirror', url: 'https://spam.example.com/copy', description: 'drop' },
              { title: 'Other Site', url: 'https://other.org/page', description: 'drop' },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const out = (await Effect.runPromise(
      webSearchTool.execute(
        {
          query: 'example docs',
          max_results: 8,
          allowed_domains: ['example.com'],
          blocked_domains: ['spam.example.com'],
        },
        {
          session: { cwd: process.cwd(), sessionId: 'web-sess' },
          model: 'test-model',
          sandboxPolicy: testSandboxPolicy(process.cwd(), 'unrestricted'),
        }
      )
    )) as string;

    expect(out).toContain('https://docs.example.com/intro');
    expect(out).not.toContain('spam.example.com');
    expect(out).not.toContain('other.org');
  });
});

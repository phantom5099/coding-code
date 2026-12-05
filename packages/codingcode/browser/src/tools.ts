import { z } from 'zod';
import { Effect } from 'effect';
import type { Context } from 'effect';
import { AgentError, type IncomingPart } from '@codingcode/util';
import { findModel } from '@codingcode/model';
import { assertNetworkTarget, parseNetworkTarget } from '@codingcode/sandbox';
import { defineTool, type ToolDefinition, type ToolExecCtx } from '@codingcode/tool';
import { BrowserSessionService } from './service.js';

type BrowserSessionShape = Context.Tag.Service<typeof BrowserSessionService>;

const MAX_SNAPSHOT_CHARS = 32_000;

function assertBrowserAllowed(ctx: ToolExecCtx | undefined): Effect.Effect<void, AgentError> {
  const isDelegated =
    ctx?.session?.parentSessionId !== undefined || ctx?.agentName !== undefined;
  if (isDelegated && (!ctx?.sandboxPolicy || ctx.sandboxPolicy.enforcement === 'required')) {
    return Effect.fail(
      new AgentError(
        'TOOL_NOT_ALLOWED',
        'Headless browser tools require interactive network approval and cannot run in a restricted delegated subagent'
      )
    );
  }
  return Effect.void;
}

const navigateParams = z.object({
  url: z.string().url().describe('HTTP(S) URL to navigate the headless browser tab to'),
  wait_until: z
    .enum(['load', 'domcontentloaded', 'networkidle'])
    .optional()
    .describe('Navigation lifecycle event to wait for (default "domcontentloaded")'),
});

export const createBrowserNavigateTool = (svc: BrowserSessionShape) =>
  defineTool({
  name: 'browser_navigate',
  concurrencySafe: false,
  compactable: true,
  deferLoading: true,
  approval: { action: 'network', requiresConfirmation: true },
  describeOperation: (args) => {
    try {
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
    'Navigate the session headless Chromium page to an HTTP(S) URL and return page title, final URL, and console diagnostics.',
  parameters: navigateParams,
  execute: ({ url, wait_until = 'domcontentloaded' }, ctx) =>
    Effect.gen(function* () {
      yield* assertBrowserAllowed(ctx);
      if (!ctx?.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_NETWORK_DENIED', 'browser_navigate requires a sandbox policy')
        );
      }
      yield* Effect.try({
        try: () => assertNetworkTarget(ctx.sandboxPolicy!, url),
        catch: (e) =>
          e instanceof AgentError ? e : AgentError.toolExecutionFailed('browser_navigate', e),
      });

      const slot = yield* svc.getPage(ctx.session?.sessionId ?? 'default');
      return yield* Effect.tryPromise({
        try: async () => {
          const resp = await slot.page.goto(url, { waitUntil: wait_until, timeout: 25_000 });
          const finalUrl = slot.page.url();
          assertNetworkTarget(ctx.sandboxPolicy!, finalUrl);
          const title = await slot.page.title();
          const logs = slot.drainConsoleLogs();
          return [
            `Navigated to: ${finalUrl}`,
            `Status: ${resp?.status() ?? 'unknown'}`,
            `Title: ${title || '(untitled)'}`,
            logs.length > 0 ? `Console/Page Errors:\n${logs.join('\n')}` : '',
          ]
            .filter(Boolean)
            .join('\n');
        },
        catch: (e) =>
          e instanceof AgentError ? e : AgentError.toolExecutionFailed('browser_navigate', e),
      });
    }),
});

const snapshotParams = z.object({
  selector: z
    .string()
    .optional()
    .describe('Optional CSS/Playwright selector to scope the ARIA accessibility snapshot (default "body")'),
});

export const createBrowserSnapshotTool = (svc: BrowserSessionShape) =>
  defineTool({
  name: 'browser_snapshot',
  concurrencySafe: false,
  compactable: true,
  deferLoading: true,
  approval: { action: 'other' },
  description:
    'Capture a semantic ARIA accessibility tree snapshot of the current browser page along with recent console errors.',
  parameters: snapshotParams,
    execute: ({ selector = 'body' }, ctx) =>
    Effect.gen(function* () {
      yield* assertBrowserAllowed(ctx);
      const slot = yield* svc.getPage(ctx?.session?.sessionId ?? 'default');
      return yield* Effect.tryPromise({
        try: async () => {
          const title = await slot.page.title();
          const url = slot.page.url();
          const rawTree = await slot.page.locator(selector).first().ariaSnapshot({ timeout: 10_000 });
          const tree =
            rawTree.length > MAX_SNAPSHOT_CHARS
              ? `${rawTree.slice(0, MAX_SNAPSHOT_CHARS)}\n... [snapshot truncated]`
              : rawTree;
          const logs = slot.drainConsoleLogs();
          return [
            `URL: ${url}`,
            `Title: ${title || '(untitled)'}`,
            logs.length > 0 ? `Console/Page Errors:\n${logs.join('\n')}` : '',
            'Accessibility Snapshot:',
            tree || '(empty snapshot)',
          ]
            .filter(Boolean)
            .join('\n');
        },
        catch: (e) => AgentError.toolExecutionFailed('browser_snapshot', e),
      });
    }),
});

const actParams = z.object({
  action: z
    .enum(['click', 'fill', 'press', 'select', 'hover', 'evaluate'])
    .describe('Browser interaction action to perform'),
  selector: z
    .string()
    .optional()
    .describe('CSS or Playwright locator string (e.g. "button[type=submit]", "text=Sign in")'),
  role: z
    .string()
    .optional()
    .describe('ARIA role when targeting via getByRole (e.g. "button", "textbox", "link")'),
  name: z
    .string()
    .optional()
    .describe('Accessible name filter when using role'),
  value: z
    .string()
    .optional()
    .describe('Text value for fill/select, key name for press, or JS expression for evaluate'),
});

export const createBrowserActTool = (svc: BrowserSessionShape) =>
  defineTool({
  name: 'browser_act',
  concurrencySafe: false,
  compactable: true,
  deferLoading: true,
  approval: { action: 'other', requiresConfirmation: false },
  describeOperation: (args) => ({
    action: 'other',
    requiresConfirmation: args.action === 'evaluate',
  }),
  description:
    'Interact with elements on the current browser page (click, fill, press, select, hover, or evaluate JavaScript).',
  parameters: actParams,
    execute: ({ action, selector, role, name, value }, ctx) =>
    Effect.gen(function* () {
      yield* assertBrowserAllowed(ctx);
      const slot = yield* svc.getPage(ctx?.session?.sessionId ?? 'default');
      return yield* Effect.tryPromise({
        try: async () => {
          const page = slot.page;
          if (action === 'evaluate') {
            if (!value) {
              throw new AgentError(
                'INVALID_INPUT',
                'browser_act with action="evaluate" requires value containing JavaScript expression'
              );
            }
            const evalRes = await page.evaluate(value);
            const serialized =
              typeof evalRes === 'string'
                ? evalRes
                : JSON.stringify(evalRes, null, 2) ?? 'undefined';
            return `Evaluate result:\n${serialized.slice(0, 16_000)}`;
          }

          const locator = role
            ? page.getByRole(role as Parameters<typeof page.getByRole>[0], name ? { name } : undefined).first()
            : selector
              ? page.locator(selector).first()
              : null;

          if (!locator) {
            throw new AgentError(
              'INVALID_INPUT',
              `browser_act (${action}) requires either selector or role`
            );
          }

          if (action === 'click') {
            await locator.click({ timeout: 10_000 });
          } else if (action === 'hover') {
            await locator.hover({ timeout: 10_000 });
          } else if (action === 'fill') {
            await locator.fill(value ?? '', { timeout: 10_000 });
          } else if (action === 'press') {
            await locator.press(value ?? 'Enter', { timeout: 10_000 });
          } else if (action === 'select') {
            await locator.selectOption(value ?? '', { timeout: 10_000 });
          }

          const logs = slot.drainConsoleLogs();
          return [
            `Performed ${action} on ${role ? `role=${role}${name ? `[name="${name}"]` : ''}` : selector}`,
            `Current URL: ${page.url()}`,
            logs.length > 0 ? `Console/Page Errors:\n${logs.join('\n')}` : '',
          ]
            .filter(Boolean)
            .join('\n');
        },
        catch: (e) =>
          e instanceof AgentError ? e : AgentError.toolExecutionFailed('browser_act', e),
      });
    }),
});

const screenshotParams = z.object({
  full_page: z.boolean().optional().describe('Capture full scrollable page (default false)'),
  selector: z.string().optional().describe('Optional element selector to screenshot'),
});

export const createBrowserScreenshotTool = (svc: BrowserSessionShape) =>
  defineTool({
  name: 'browser_screenshot',
  concurrencySafe: false,
  compactable: true,
  deferLoading: true,
  approval: { action: 'other' },
  description:
    'Capture a PNG screenshot of the current browser viewport or a target element for multimodal visual inspection.',
  parameters: screenshotParams,
  execute: ({ full_page = false, selector }, ctx) =>
    Effect.gen(function* () {
      yield* assertBrowserAllowed(ctx);
      if (ctx?.model) {
        const entry = findModel(ctx.model);
        if (entry && !entry.capabilities.vision) {
          return yield* Effect.fail(
            new AgentError(
              'TOOL_EXECUTION_FAILED',
              `Active model "${ctx.model}" does not support vision screenshots; use browser_snapshot instead`
            )
          );
        }
      }
      const slot = yield* svc.getPage(ctx?.session?.sessionId ?? 'default');
      return yield* Effect.tryPromise({
        try: async () => {
          const buf = selector
            ? await slot.page.locator(selector).first().screenshot({ type: 'png', timeout: 10_000 })
            : await slot.page.screenshot({ type: 'png', fullPage: full_page, timeout: 10_000 });
          const parts: IncomingPart[] = [
            {
              type: 'text',
              text: `Browser screenshot captured from ${slot.page.url()} (${buf.length} bytes)`,
            },
            {
              type: 'media',
              bytes: new Uint8Array(buf),
              filename: 'browser-screenshot.png',
              declaredMimeType: 'image/png',
            },
          ];
          return parts;
        },
        catch: (e) => AgentError.toolExecutionFailed('browser_screenshot', e),
      });
    }),
});

export const createBrowserTools = (
  svc: BrowserSessionShape
): readonly ToolDefinition<any>[] => [
  createBrowserNavigateTool(svc),
  createBrowserSnapshotTool(svc),
  createBrowserActTool(svc),
  createBrowserScreenshotTool(svc),
];

export const makeBrowserTools: Effect.Effect<
  readonly ToolDefinition<any>[],
  never,
  BrowserSessionService
> = Effect.gen(function* () {
  const svc = yield* BrowserSessionService;
  return createBrowserTools(svc);
});

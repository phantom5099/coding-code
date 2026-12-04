import { Context, Effect, Layer } from 'effect';
import { AgentError } from '@codingcode/util';
import type { Browser, BrowserContext, Page } from 'playwright-core';

const MAX_CONSOLE_ENTRIES = 50;

export interface PageSlot {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly consoleLogs: string[];
  drainConsoleLogs(): string[];
}

export interface BrowserSessionShape {
  getPage(sessionId: string): Effect.Effect<PageSlot, AgentError>;
  disposeSession(sessionId: string): Effect.Effect<void>;
}

export class BrowserSessionService extends Context.Tag('BrowserSession')<
  BrowserSessionService,
  BrowserSessionShape
>() {}

async function launchChromiumBrowser(): Promise<Browser> {
  const pw = await import('playwright-core');
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (executablePath) {
    return await pw.chromium.launch({ headless: true, executablePath });
  }

  const channels: ReadonlyArray<'chrome' | 'msedge'> =
    process.platform === 'win32' ? ['msedge', 'chrome'] : ['chrome', 'msedge'];

  let lastErr: unknown;
  for (const channel of channels) {
    try {
      return await pw.chromium.launch({ headless: true, channel });
    } catch (err) {
      lastErr = err;
    }
  }

  try {
    return await pw.chromium.launch({ headless: true });
  } catch (err) {
    throw new AgentError(
      'TOOL_EXECUTION_FAILED',
      `Failed to launch headless Chromium (install Chrome/Edge or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH): ${
        err instanceof Error ? err.message : String(lastErr ?? err)
      }`
    );
  }
}

export const BrowserSessionLayer = Layer.scoped(
  BrowserSessionService,
  Effect.gen(function* () {
    let browser: Browser | null = null;
    let launching: Promise<Browser> | null = null;
    const slots = new Map<string, PageSlot>();

    const ensureBrowser = async (): Promise<Browser> => {
      if (browser && browser.isConnected()) return browser;
      if (!launching) {
        launching = launchChromiumBrowser()
          .then((b) => {
            browser = b;
            launching = null;
            return b;
          })
          .catch((err) => {
            launching = null;
            throw err;
          });
      }
      return await launching;
    };

    const getPage = (sessionId: string): Effect.Effect<PageSlot, AgentError> =>
      Effect.tryPromise({
        try: async () => {
          const key = sessionId || 'default';
          const existing = slots.get(key);
          if (existing && !existing.page.isClosed()) {
            return existing;
          }
          const b = await ensureBrowser();
          const context = await b.newContext({
            viewport: { width: 1280, height: 800 },
          });
          const page = await context.newPage();
          const consoleLogs: string[] = [];
          const pushLog = (entry: string) => {
            consoleLogs.push(entry);
            if (consoleLogs.length > MAX_CONSOLE_ENTRIES) {
              consoleLogs.shift();
            }
          };
          page.on('console', (msg) => {
            const type = msg.type();
            if (type === 'error' || type === 'warning') {
              pushLog(`[console.${type}] ${msg.text().slice(0, 400)}`);
            }
          });
          page.on('pageerror', (err) => {
            pushLog(`[pageerror] ${err.message.slice(0, 400)}`);
          });

          const slot: PageSlot = {
            context,
            page,
            consoleLogs,
            drainConsoleLogs: () => {
              const copy = [...consoleLogs];
              consoleLogs.length = 0;
              return copy;
            },
          };
          slots.set(key, slot);
          return slot;
        },
        catch: (err) =>
          err instanceof AgentError
            ? err
            : AgentError.toolExecutionFailed('browser', err),
      });

    const disposeSession = (sessionId: string): Effect.Effect<void> =>
      Effect.promise(async () => {
        const slot = slots.get(sessionId);
        if (!slot) return;
        slots.delete(sessionId);
        await slot.context.close().catch(() => undefined);
      });

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        for (const slot of slots.values()) {
          await slot.context.close().catch(() => undefined);
        }
        slots.clear();
        if (browser) {
          await browser.close().catch(() => undefined);
          browser = null;
        }
      })
    );

    return { getPage, disposeSession };
  })
);

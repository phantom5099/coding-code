import { describe, it, expect } from 'vitest';
import { Effect, Layer } from 'effect';
import {
  BrowserSessionService,
  browserActTool,
  browserNavigateTool,
  browserScreenshotTool,
  browserSnapshotTool,
} from '@codingcode/browser';
import { testSandboxPolicy } from '../../../helpers/sandbox.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function makeMockBrowserLayer(opts?: {
  redirectToUrl?: string;
  initialConsoleErrors?: string[];
}) {
  const actions: string[] = [];
  let currentUrl = opts?.redirectToUrl ?? 'http://127.0.0.1:3000/app';
  const consoleLogs = [...(opts?.initialConsoleErrors ?? [])];

  const locatorObj = {
    first: () => ({
      ariaSnapshot: async () => '- main:\n  - button "Submit"',
      click: async () => {
        actions.push('click');
      },
      fill: async (v: string) => {
        actions.push(`fill:${v}`);
      },
      press: async (k: string) => {
        actions.push(`press:${k}`);
      },
      hover: async () => {
        actions.push('hover');
      },
      selectOption: async (v: string) => {
        actions.push(`select:${v}`);
      },
      screenshot: async () => TINY_PNG,
    }),
  };

  const page = {
    goto: async (url: string) => {
      actions.push(`goto:${url}`);
      currentUrl = opts?.redirectToUrl ?? url;
      return { status: () => 200 };
    },
    url: () => currentUrl,
    title: async () => 'Demo App',
    locator: (sel: string) => {
      actions.push(`locator:${sel}`);
      return locatorObj;
    },
    getByRole: (role: string, rOpts?: { name?: string }) => {
      actions.push(`role:${role}:${rOpts?.name ?? ''}`);
      return locatorObj;
    },
    evaluate: async (expr: string) => {
      actions.push(`eval:${expr}`);
      return { evaluated: expr };
    },
    screenshot: async () => TINY_PNG,
    isClosed: () => false,
  };

  const layer = Layer.succeed(BrowserSessionService, {
    getPage: () =>
      Effect.succeed({
        context: {} as any,
        page: page as any,
        consoleLogs,
        drainConsoleLogs: () => {
          const out = [...consoleLogs];
          consoleLogs.length = 0;
          return out;
        },
      }),
    disposeSession: () => Effect.void,
  });

  return { actions, layer };
}

describe('browser tools sandbox enforcement, ARIA snapshot, actions, and screenshots', () => {
  it('blocks browser_navigate under no-network sandbox and blocks cross-host redirects outside allowlist', async () => {
    const { actions, layer } = makeMockBrowserLayer({
      redirectToUrl: 'https://evil.example.org/steal',
    });

    const noNetExit = await Effect.runPromiseExit(
      browserNavigateTool
        .execute(
          { url: 'https://allowed.example.com/start' },
          {
            session: { cwd: process.cwd(), sessionId: 'b-1' },
            model: 'test-model',
            sandboxPolicy: testSandboxPolicy(process.cwd(), 'workspace-write'),
          }
        )
        .pipe(Effect.provide(layer))
    );
    expect(noNetExit._tag).toBe('Failure');
    expect(actions).toHaveLength(0);

    const allowlistPolicy = {
      ...testSandboxPolicy(process.cwd(), 'workspace-write'),
      network: {
        mode: 'allowlist' as const,
        hosts: ['allowed.example.com'],
        ports: [443],
      },
    };
    const redirectExit = await Effect.runPromiseExit(
      browserNavigateTool
        .execute(
          { url: 'https://allowed.example.com/start' },
          {
            session: { cwd: process.cwd(), sessionId: 'b-1' },
            model: 'test-model',
            sandboxPolicy: allowlistPolicy,
          }
        )
        .pipe(Effect.provide(layer))
    );
    expect(redirectExit._tag).toBe('Failure');
  });

  it('captures ARIA snapshot with drained console errors and executes role/selector/evaluate actions', async () => {
    const { actions, layer } = makeMockBrowserLayer({
      initialConsoleErrors: ['[pageerror] ReferenceError: foo is not defined'],
    });
    const ctx = {
      session: { cwd: process.cwd(), sessionId: 'b-2' },
      model: 'test-model',
      sandboxPolicy: testSandboxPolicy(process.cwd(), 'unrestricted'),
    };

    const snap = (await Effect.runPromise(
      browserSnapshotTool.execute({}, ctx).pipe(Effect.provide(layer))
    )) as string;
    expect(snap).toContain('button "Submit"');
    expect(snap).toContain('ReferenceError: foo is not defined');

    const secondSnap = (await Effect.runPromise(
      browserSnapshotTool.execute({}, ctx).pipe(Effect.provide(layer))
    )) as string;
    expect(secondSnap).not.toContain('ReferenceError');

    await Effect.runPromise(
      browserActTool
        .execute({ action: 'click', role: 'button', name: 'Submit' }, ctx)
        .pipe(Effect.provide(layer))
    );
    expect(actions).toContain('role:button:Submit');
    expect(actions).toContain('click');

    const missingTargetExit = await Effect.runPromiseExit(
      browserActTool.execute({ action: 'click' }, ctx).pipe(Effect.provide(layer))
    );
    expect(missingTargetExit._tag).toBe('Failure');

    const shotParts = await Effect.runPromise(
      browserScreenshotTool.execute({ full_page: true }, ctx).pipe(Effect.provide(layer))
    );
    expect(Array.isArray(shotParts)).toBe(true);
    const media = (shotParts as any[]).find((p) => p.type === 'media');
    expect(media?.declaredMimeType).toBe('image/png');
    expect(Buffer.from(media.bytes).equals(TINY_PNG)).toBe(true);
  });
});

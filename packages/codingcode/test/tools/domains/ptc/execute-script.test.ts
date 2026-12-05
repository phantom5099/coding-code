import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Cause, Effect } from 'effect';
import { executeScriptTool } from '@codingcode/ptc';
import { testSandboxPolicy } from '../../../helpers/sandbox.js';

describe('PTC execute_script read-only orchestration', () => {
  let workspaceDir: string;
  let outsideDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'cc-ptc-ws-'));
    outsideDir = mkdtempSync(join(tmpdir(), 'cc-ptc-outside-'));
  });

  afterEach(() => {
    if (existsSync(workspaceDir)) rmSync(workspaceDir, { recursive: true, force: true });
    if (existsSync(outsideDir)) rmSync(outsideDir, { recursive: true, force: true });
  });

  const makeCtx = () => ({
    session: { cwd: workspaceDir, sessionId: 'ptc-sess' },
    model: 'test-model',
    sandboxPolicy: testSandboxPolicy(workspaceDir, 'unrestricted'),
  });

  it('strips TypeScript types and orchestrates read-only FS tools over stdio RPC', async () => {
    writeFileSync(join(workspaceDir, 'alpha.ts'), 'export const VALUE = 123;\n', 'utf8');
    writeFileSync(join(workspaceDir, 'beta.ts'), 'export const VALUE = 456;\n', 'utf8');

    const code = `
      interface Summary { files: string; alpha: string; }
      const files: string = await tools.searchFiles({ pattern: '*.ts' });
      const alpha: string = await tools.readFile({ path: 'alpha.ts', offset: 1, limit: 10 });
      const result: Summary = { files, alpha };
      return result;
    `;

    const out = (await Effect.runPromise(
      executeScriptTool.execute({ code, timeout_ms: 15_000 }, makeCtx())
    )) as string;

    expect(out).toContain('alpha.ts');
    expect(out).toContain('beta.ts');
    expect(out).toContain('VALUE = 123');
    expect(out).toContain('2 read-only tool call(s)');
  }, 25_000);

  it('blocks RPC reads escaping the workspace root', async () => {
    const secretFile = join(outsideDir, 'secret.txt');
    writeFileSync(secretFile, 'TOP_SECRET_TOKEN', 'utf8');

    const code = `
      return await tools.readFile(${JSON.stringify(secretFile)});
    `;

    const exit = await Effect.runPromiseExit(
      executeScriptTool.execute({ code, timeout_ms: 15_000 }, makeCtx())
    );

    expect(exit._tag).toBe('Failure');
    if (exit._tag === 'Failure') {
      expect(Cause.pretty(exit.cause)).not.toContain('TOP_SECRET_TOKEN');
    }
  }, 25_000);

  it('enforces the 200 read-only tool call cap within a single script execution', async () => {
    writeFileSync(join(workspaceDir, 'one.txt'), 'ok\n', 'utf8');

    const code = `
      for (let i = 0; i < 205; i++) {
        await tools.listDir({ path: '.', depth: 1 });
      }
      return 'unreachable';
    `;

    const exit = await Effect.runPromiseExit(
      executeScriptTool.execute({ code, timeout_ms: 20_000 }, makeCtx())
    );

    expect(exit._tag).toBe('Failure');
    if (exit._tag === 'Failure') {
      expect(Cause.pretty(exit.cause)).toContain('200');
    }
  }, 30_000);
});

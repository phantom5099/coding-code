import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Effect } from 'effect';
import {
  FileObservationLayer,
  FileObservationService,
  createApplyPatchTool,
  createReadFileTool,
} from '@codingcode/fs';
import { testSandboxPolicy } from '../../../helpers/sandbox.js';

const applyPatchTool = createApplyPatchTool();

describe('apply_patch V4A semantics and FileObservation CAS', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'cc-apply-patch-test-'));
  });

  afterEach(() => {
    if (existsSync(workspaceDir)) {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  const makeCtx = (sessionId = 'sess-1') => ({
    session: { cwd: workspaceDir, sessionId },
    model: 'test-model',
    sandboxPolicy: testSandboxPolicy(workspaceDir),
  });

  it('applies Add, Update, Move, and Delete operations in one multi-file patch', async () => {
    writeFileSync(join(workspaceDir, 'keep.ts'), 'const a = 1;\nconst b = 2;\n', 'utf8');
    writeFileSync(join(workspaceDir, 'legacy.ts'), 'export const oldName = true;\n', 'utf8');
    writeFileSync(join(workspaceDir, 'obsolete.txt'), 'remove me\n', 'utf8');

    const patch = [
      '*** Begin Patch',
      '*** Add File: nested/created.ts',
      '+export const created = 42;',
      '*** Update File: keep.ts',
      '@@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 20;',
      '*** Update File: legacy.ts',
      '*** Move to: renamed/modern.ts',
      '@@',
      '-export const oldName = true;',
      '+export const modernName = true;',
      '*** Delete File: obsolete.txt',
      '*** End Patch',
    ].join('\n');

    await Effect.runPromise(applyPatchTool.execute({ patch }, makeCtx()));

    expect(readFileSync(join(workspaceDir, 'nested/created.ts'), 'utf8')).toBe(
      'export const created = 42;\n'
    );
    expect(readFileSync(join(workspaceDir, 'keep.ts'), 'utf8')).toBe(
      'const a = 1;\nconst b = 20;\n'
    );
    expect(existsSync(join(workspaceDir, 'legacy.ts'))).toBe(false);
    expect(readFileSync(join(workspaceDir, 'renamed/modern.ts'), 'utf8')).toBe(
      'export const modernName = true;\n'
    );
    expect(existsSync(join(workspaceDir, 'obsolete.txt'))).toBe(false);
  });

  it('matches lines across trailing-whitespace, indentation, and unicode punctuation tiers', async () => {
    writeFileSync(
      join(workspaceDir, 'fuzzy.txt'),
      [
        'alpha   ',
        '    indentedTarget();',
        'const label = \u201Chello\u201D \u2014 \u2018world\u2019;',
        '',
      ].join('\n'),
      'utf8'
    );

    const patch = [
      '*** Begin Patch',
      '*** Update File: fuzzy.txt',
      '@@',
      '-alpha',
      '+ALPHA',
      '@@',
      '-indentedTarget();',
      '+    replacedTarget();',
      '@@',
      '-const label = "hello" - \'world\';',
      '+const label = "normalized";',
      '*** End Patch',
    ].join('\n');

    await Effect.runPromise(applyPatchTool.execute({ patch }, makeCtx()));

    expect(readFileSync(join(workspaceDir, 'fuzzy.txt'), 'utf8')).toBe(
      ['ALPHA', '    replacedTarget();', 'const label = "normalized";', ''].join('\n')
    );
  });

  it('uses @@ context header to disambiguate duplicate blocks', async () => {
    writeFileSync(
      join(workspaceDir, 'dup.ts'),
      [
        'function first() {',
        '  return 1;',
        '}',
        'function second() {',
        '  return 1;',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );

    const patch = [
      '*** Begin Patch',
      '*** Update File: dup.ts',
      '@@ function second() {',
      '-  return 1;',
      '+  return 2;',
      '*** End Patch',
    ].join('\n');

    await Effect.runPromise(applyPatchTool.execute({ patch }, makeCtx()));

    expect(readFileSync(join(workspaceDir, 'dup.ts'), 'utf8')).toBe(
      [
        'function first() {',
        '  return 1;',
        '}',
        'function second() {',
        '  return 2;',
        '}',
        '',
      ].join('\n')
    );
  });

  it('preserves CRLF line endings when updating a CRLF file', async () => {
    writeFileSync(join(workspaceDir, 'win.txt'), 'first\r\nsecond\r\nthird\r\n', 'utf8');

    const patch = [
      '*** Begin Patch',
      '*** Update File: win.txt',
      '@@',
      ' first',
      '-second',
      '+SECOND',
      ' third',
      '*** End Patch',
    ].join('\n');

    await Effect.runPromise(applyPatchTool.execute({ patch }, makeCtx()));

    expect(readFileSync(join(workspaceDir, 'win.txt'), 'utf8')).toBe(
      'first\r\nSECOND\r\nthird\r\n'
    );
  });

  it('leaves earlier files untouched when a later hunk in the same patch fails', async () => {
    writeFileSync(join(workspaceDir, 'one.txt'), 'original\n', 'utf8');
    writeFileSync(join(workspaceDir, 'two.txt'), 'actual\n', 'utf8');

    const patch = [
      '*** Begin Patch',
      '*** Add File: should-not-exist.txt',
      '+new file',
      '*** Update File: one.txt',
      '@@',
      '-original',
      '+mutated',
      '*** Update File: two.txt',
      '@@',
      '-missing line',
      '+broken',
      '*** End Patch',
    ].join('\n');

    const exit = await Effect.runPromiseExit(applyPatchTool.execute({ patch }, makeCtx()));

    expect(exit._tag).toBe('Failure');
    expect(existsSync(join(workspaceDir, 'should-not-exist.txt'))).toBe(false);
    expect(readFileSync(join(workspaceDir, 'one.txt'), 'utf8')).toBe('original\n');
    expect(readFileSync(join(workspaceDir, 'two.txt'), 'utf8')).toBe('actual\n');
  });

  it('rejects Add File when target file already exists on disk', async () => {
    writeFileSync(join(workspaceDir, 'existing.txt'), 'keep me\n', 'utf8');

    const patch = [
      '*** Begin Patch',
      '*** Add File: existing.txt',
      '+overwrite attempt',
      '*** End Patch',
    ].join('\n');

    const exit = await Effect.runPromiseExit(applyPatchTool.execute({ patch }, makeCtx()));

    expect(exit._tag).toBe('Failure');
    expect(readFileSync(join(workspaceDir, 'existing.txt'), 'utf8')).toBe('keep me\n');
  });

  it('enforces read-before-write and external modification CAS when FileObservationLayer is provided', async () => {
    const target = join(workspaceDir, 'guarded.txt');
    writeFileSync(target, 'v1\n', 'utf8');
    const ctx = makeCtx('cas-session');

    const program = Effect.gen(function* () {
      const obs = yield* FileObservationService;
      const casApplyPatchTool = createApplyPatchTool(obs);
      const casReadFileTool = createReadFileTool(obs);
      const unreadAttempt = yield* Effect.either(
        casApplyPatchTool.execute(
          { patch: '*** Begin Patch\n*** Update File: guarded.txt\n@@\n-v1\n+v2\n*** End Patch' },
          ctx
        )
      );

      yield* casReadFileTool.execute({ path: 'guarded.txt', offset: 1, limit: 50 }, ctx);
      writeFileSync(target, 'external-edit\n', 'utf8');

      const staleAttempt = yield* Effect.either(
        casApplyPatchTool.execute(
          {
            patch:
              '*** Begin Patch\n*** Update File: guarded.txt\n@@\n-external-edit\n+v2\n*** End Patch',
          },
          ctx
        )
      );

      yield* casReadFileTool.execute({ path: 'guarded.txt', offset: 1, limit: 50 }, ctx);
      yield* casApplyPatchTool.execute(
        {
          patch:
            '*** Begin Patch\n*** Update File: guarded.txt\n@@\n-external-edit\n+v2\n*** End Patch',
        },
        ctx
      );
      yield* casApplyPatchTool.execute(
        { patch: '*** Begin Patch\n*** Update File: guarded.txt\n@@\n-v2\n+v3\n*** End Patch' },
        ctx
      );

      return { unreadAttempt, staleAttempt };
    }).pipe(Effect.provide(FileObservationLayer));

    const { unreadAttempt, staleAttempt } = await Effect.runPromise(program);

    expect(unreadAttempt._tag).toBe('Left');
    expect(staleAttempt._tag).toBe('Left');
    expect(readFileSync(target, 'utf8')).toBe('v3\n');
  });

  it('blocks apply_patch from modifying .codingcode/mcp.yaml across .yml, case, trailing-dot, and symlink variants', async () => {
    mkdirSync(join(workspaceDir, '.codingcode'), { recursive: true });
    const blockedTargets = [
      '.codingcode/mcp.yaml',
      '.codingcode/mcp.yml',
      '.codingcode/MCP.YML',
      '.codingcode/mcp.yaml.',
    ];

    for (const relPath of blockedTargets) {
      const patch = `*** Begin Patch\n*** Add File: ${relPath}\n+servers: []\n*** End Patch`;
      const exit = await Effect.runPromiseExit(applyPatchTool.execute({ patch }, makeCtx()));
      expect(exit._tag, relPath).toBe('Failure');
    }

    const mcpPath = join(workspaceDir, '.codingcode', 'mcp.yaml');
    writeFileSync(mcpPath, 'servers: []\n', 'utf8');
    const linkPath = join(workspaceDir, 'mcp-link.txt');
    let symlinkCreated = false;
    try {
      symlinkSync(mcpPath, linkPath);
      symlinkCreated = true;
    } catch {
      // Windows non-elevated account without Developer Mode may disallow symlinks
    }

    if (symlinkCreated) {
      const unrestrictedCtx = {
        ...makeCtx('sym-sess'),
        sandboxPolicy: {
          ...testSandboxPolicy(workspaceDir),
          mode: 'unrestricted' as const,
          enforcement: 'disabled' as const,
        },
      };
      const symExit = await Effect.runPromiseExit(
        applyPatchTool.execute(
          { patch: '*** Begin Patch\n*** Update File: mcp-link.txt\n@@\n-servers: []\n+servers:\n*** End Patch' },
          unrestrictedCtx
        )
      );
      expect(symExit._tag).toBe('Failure');
      expect(readFileSync(mcpPath, 'utf8')).toBe('servers: []\n');
    }
  });

  it('blocks subagents and unattended sandboxed bypass sessions from patching .codingcode/hooks.yaml or .yml while allowing interactive root sessions', async () => {
    mkdirSync(join(workspaceDir, '.codingcode'), { recursive: true });
    const hooksYmlPatch = '*** Begin Patch\n*** Add File: .codingcode/hooks.yml\n+hooks: []\n*** End Patch';

    const subagentExit = await Effect.runPromiseExit(
      applyPatchTool.execute(
        { patch: hooksYmlPatch },
        { ...makeCtx('sub-sess'), agentName: 'worker-1' }
      )
    );
    expect(subagentExit._tag).toBe('Failure');

    const cronBypassExit = await Effect.runPromiseExit(
      applyPatchTool.execute(
        { patch: hooksYmlPatch },
        {
          ...makeCtx('cron-sess'),
          permissionMode: 'bypass',
          sandboxPolicy: {
            ...testSandboxPolicy(workspaceDir),
            mode: 'workspace-write',
            enforcement: 'required',
          },
        }
      )
    );
    expect(cronBypassExit._tag).toBe('Failure');
    expect(existsSync(join(workspaceDir, '.codingcode', 'hooks.yml'))).toBe(false);

    await Effect.runPromise(
      applyPatchTool.execute(
        { patch: '*** Begin Patch\n*** Add File: .codingcode/hooks.yaml\n+hooks: []\n*** End Patch' },
        { ...makeCtx('root-sess'), permissionMode: 'askBeforeExec' }
      )
    );
    expect(readFileSync(join(workspaceDir, '.codingcode', 'hooks.yaml'), 'utf8')).toBe('hooks: []\n');
  });
});

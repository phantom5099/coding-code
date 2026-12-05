import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Effect } from 'effect';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { createReadFileTool, createApplyPatchTool, searchTool, globTool } from '@codingcode/fs';
import { testSandboxPolicy } from '../../../helpers/sandbox.js';

const readFileTool = createReadFileTool();
const applyPatchTool = createApplyPatchTool();

describe('tools/domains/fs projectPath isolation', () => {
  let globalDir: string;
  let projectDir: string;

  beforeEach(() => {
    globalDir = join(tmpdir(), `global-${randomUUID().slice(0, 8)}`);
    projectDir = join(tmpdir(), `project-${randomUUID().slice(0, 8)}`);
    mkdirSync(globalDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(globalDir, 'config'), { recursive: true });
    writeFileSync(
      join(globalDir, 'config', 'models.json'),
      '{"active":"p","providers":[]}',
      'utf8'
    );
  });

  afterEach(() => {
    try {
      rmSync(globalDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    try {
      rmSync(projectDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const ctx = (cwd: string) => ({
    session: { cwd, sessionId: 'test-sid' },
    model: 'test-model',
    sandboxPolicy: testSandboxPolicy(cwd),
  });

  it('read_file uses ctx.projectPath over workspaceCwd', async () => {
    writeFileSync(join(projectDir, 'a.txt'), 'hello', 'utf8');
    const result = await Effect.runPromise(
      readFileTool.execute({ path: 'a.txt', offset: 1, limit: 200 }, ctx(projectDir))
    );
    expect(result).toContain('hello');
  });

  it('apply_patch Add File writes to ctx.projectPath', async () => {
    await Effect.runPromise(
      applyPatchTool.execute(
        { patch: '*** Begin Patch\n*** Add File: b.txt\n+written\n*** End Patch' },
        ctx(projectDir)
      ) as any
    );
    expect(globalDir).not.toBe(projectDir);
    const written = readFileSync(join(projectDir, 'b.txt'), 'utf8');
    expect(written).toBe('written\n');
    expect(() => readFileSync(join(globalDir, 'b.txt'), 'utf8')).toThrow();
  });

  it('apply_patch Update File edits in ctx.projectPath', async () => {
    writeFileSync(join(projectDir, 'c.txt'), 'old', 'utf8');
    const result = await Effect.runPromise(
      applyPatchTool.execute(
        { patch: '*** Begin Patch\n*** Update File: c.txt\n@@\n-old\n+new\n*** End Patch' },
        ctx(projectDir)
      )
    );
    expect(result).toContain('M c.txt');
    expect(readFileSync(join(projectDir, 'c.txt'), 'utf8')).toBe('new');
  });

  it('search_code searches ctx.projectPath', async () => {
    writeFileSync(join(projectDir, 'd.txt'), 'needle', 'utf8');
    writeFileSync(join(globalDir, 'e.txt'), 'needle', 'utf8');
    const result = await Effect.runPromise(
      searchTool.execute(
        { pattern: 'needle', glob: '*.txt', max_results: 30 },
        ctx(projectDir)
      ) as any
    );
    expect(result).toContain('d.txt');
    expect(result).not.toContain('e.txt');
  });

  it('search_files lists ctx.projectPath', async () => {
    writeFileSync(join(projectDir, 'f.ts'), '', 'utf8');
    writeFileSync(join(globalDir, 'g.ts'), '', 'utf8');
    const result = await Effect.runPromise(
      globTool.execute({ pattern: '*.ts', path: '.', max_results: 50 }, ctx(projectDir))
    );
    expect(result).toContain('f.ts');
    expect(result).not.toContain('g.ts');
  });

  it('falls back to process.cwd() when ctx.projectPath is absent', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'codingcode-test-fallback-cwd-'));
    const originalCwd = process.cwd();
    process.chdir(cwd);
    writeFileSync(join(cwd, 'h-test.txt'), 'fallback', 'utf8');
    try {
      const result = await Effect.runPromise(
        readFileTool.execute(
          { path: 'h-test.txt', offset: 1, limit: 200 },
          { session: { cwd, sessionId: 'test-sid' }, model: 'test-model', sandboxPolicy: testSandboxPolicy(cwd) }
        )
      );
      expect(result).toContain('fallback');
    } finally {
      process.chdir(originalCwd);
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

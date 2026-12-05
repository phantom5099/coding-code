import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Effect } from 'effect';
import { createApplyPatchTool } from '@codingcode/fs';

const applyPatchTool = createApplyPatchTool();
import { writeFile, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { testSandboxPolicy } from '../helpers/sandbox.js';

const testFile = join(tmpdir(), 'coding-agent-edit-test-' + Date.now() + '.txt');
const ctx = {
  session: { cwd: tmpdir(), sessionId: 'test-sid' },
  model: 'test-model',
  sandboxPolicy: testSandboxPolicy(tmpdir()),
};

const initialContent = `line one
line two
line three
line two
line four`;

function makeUpdatePatch(hunkBody: string): string {
  return `*** Begin Patch\n*** Update File: ${testFile}\n@@\n${hunkBody}\n*** End Patch`;
}

beforeEach(async () => {
  await writeFile(testFile, initialContent);
});

afterEach(async () => {
  await rm(testFile, { force: true });
});

describe('applyPatchTool', () => {
  it('should replace a unique string', async () => {
    const result = await Effect.runPromise(
      applyPatchTool.execute({ patch: makeUpdatePatch('-line three\n+line THREE') }, ctx)
    );
    expect(result).toContain('Success');
    const content = await readFile(testFile, 'utf-8');
    expect(content).toContain('line THREE');
    expect(content).not.toContain('line three');
  });

  it('should replace content at the beginning', async () => {
    const result = await Effect.runPromise(
      applyPatchTool.execute({ patch: makeUpdatePatch('-line one\n+LINE ONE') }, ctx)
    );
    expect(result).toContain('Success');
    const content = await readFile(testFile, 'utf-8');
    expect(content).toContain('LINE ONE');
  });

  it('should replace content at the end', async () => {
    const result = await Effect.runPromise(
      applyPatchTool.execute({ patch: makeUpdatePatch('-line four\n+LINE FOUR') }, ctx)
    );
    expect(result).toContain('Success');
    const content = await readFile(testFile, 'utf-8');
    expect(content).toContain('LINE FOUR');
  });

  it('should reject when target lines match multiple locations without context', async () => {
    const exit = await Effect.runPromiseExit(
      applyPatchTool.execute({ patch: makeUpdatePatch('-line two\n+LINE TWO') }, ctx)
    );
    expect(exit._tag).toBe('Failure');
  });

  it('should reject when target lines are not found', async () => {
    const exit = await Effect.runPromiseExit(
      applyPatchTool.execute({ patch: makeUpdatePatch('-nonexistent text\n+replacement') }, ctx)
    );
    expect(exit._tag).toBe('Failure');
  });

  it('should make unique by including surrounding context', async () => {
    const result = await Effect.runPromise(
      applyPatchTool.execute(
        { patch: makeUpdatePatch(' line one\n-line two\n+LINE TWO') },
        ctx
      )
    );
    expect(result).toContain('Success');
    const content = await readFile(testFile, 'utf-8');
    expect(content).toContain('line one\nLINE TWO');
    expect(content).toContain('line three\nline two');
  });
});

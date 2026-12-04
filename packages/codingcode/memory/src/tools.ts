import { z } from 'zod';
import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool, type ToolDefinition } from '@codingcode/tool';
import {
  enforceMaxBytes,
  readMemoryFile,
  resolveMemoryPath,
  writeMemoryFileAtomic,
} from './storage.js';

const MAX_MEMORY_FILE_BYTES = 16_384;

const memoryReadParams = z.object({});

export const memoryReadTool = defineTool({
  name: 'memory_read',
  concurrencySafe: true,
  compactable: true,
  approval: { action: 'file' },
  describeOperation: () => ({
    action: 'file',
    workspace: { paths: ['.codingcode/memory.md'], write: false },
  }),
  description:
    'Read persistent project memory (.codingcode/memory.md) containing durable conventions, architecture notes, and user preferences.',
  parameters: memoryReadParams,
  execute: (_args, ctx) =>
    Effect.gen(function* () {
      const cwd = ctx?.session?.cwd;
      if (!cwd) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_PATH_DENIED', 'memory_read requires project path')
        );
      }
      const memPath = resolveMemoryPath(cwd);
      const content = readMemoryFile(memPath);
      return content || '(project memory is empty)';
    }),
});

const memoryWriteParams = z.object({
  content: z
    .string()
    .describe('Updated Markdown content for project memory (.codingcode/memory.md, max 16KB)'),
});

export const memoryWriteTool = defineTool({
  name: 'memory_write',
  concurrencySafe: false,
  compactable: false,
  approval: { action: 'file', requiresConfirmation: false },
  describeOperation: () => ({
    action: 'file',
    requiresConfirmation: false,
    workspace: { paths: ['.codingcode/memory.md'], write: true },
  }),
  description:
    'Write or update persistent project memory (.codingcode/memory.md) with durable facts or user preferences across sessions.',
  parameters: memoryWriteParams,
  execute: ({ content }, ctx) =>
    Effect.gen(function* () {
      const cwd = ctx?.session?.cwd;
      if (!cwd) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_PATH_DENIED', 'memory_write requires project path')
        );
      }
      if (ctx.sandboxPolicy?.mode === 'read-only') {
        return yield* Effect.fail(
          new AgentError('SANDBOX_PATH_DENIED', 'memory_write is not allowed in read-only sandbox')
        );
      }
      const memPath = resolveMemoryPath(cwd);
      const bounded = enforceMaxBytes(content.trim(), MAX_MEMORY_FILE_BYTES);
      yield* Effect.try({
        try: () => writeMemoryFileAtomic({ path: memPath, content: bounded ? `${bounded}\n` : '' }),
        catch: (e) => AgentError.toolExecutionFailed('memory_write', e),
      });
      return `Saved project memory (${Buffer.byteLength(bounded, 'utf8')} bytes).`;
    }),
});

export const MEMORY_TOOLS: readonly ToolDefinition<any, any>[] = [memoryReadTool, memoryWriteTool];

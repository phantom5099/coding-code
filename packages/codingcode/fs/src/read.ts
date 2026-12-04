import { z } from 'zod';
import { readFile } from 'fs/promises';
import { extname } from 'path';
import { Effect, Option } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool } from '@codingcode/tool';
import { resolveFileTarget } from '@codingcode/sandbox';
import { FileObservationService, sha256Hex } from './observation.js';

const BINARY_SNIFF_BYTES = 8192;
const MAX_CHARS_PER_LINE = 2000;
const MAX_OUTPUT_BYTES = 50 * 1024;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

function isProbablyBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, BINARY_SNIFF_BYTES);
  if (sample.length === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < sample.length; i++) {
    const byte = sample[i]!;
    if (byte === 0) return true;
    if (byte < 7 || (byte > 14 && byte < 32 && byte !== 27)) {
      suspicious++;
    }
  }
  return suspicious / sample.length > 0.3;
}

export const readFileTool = defineTool({
  name: 'read_file',
  concurrencySafe: true,
  compactable: true,
  includeInMemory: true,
  approval: { action: 'file' },
  describeOperation: (args) => ({
    action: 'file',
    workspace: { paths: args.path ? [args.path] : [], write: false },
  }),
  description:
    'Read text file contents with 1-indexed line numbers and pagination. Records file state so apply_patch can safely modify the file.',
  parameters: z.object({
    path: z.string().describe('Path to the file (absolute or relative)'),
    offset: z.number().int().min(1).default(1).describe('Line to start reading from (1-indexed)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(2000)
      .default(200)
      .describe('Maximum number of lines to read'),
  }),
  execute: ({ path, offset, limit }, ctx) =>
    Effect.gen(function* () {
      if (!ctx?.session?.cwd || !ctx.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_PATH_DENIED', 'read_file requires a sandbox project path')
        );
      }
      const obsOpt = yield* Effect.serviceOption(FileObservationService);
      const filePath = yield* Effect.tryPromise({
        try: () => resolveFileTarget(ctx.sandboxPolicy!, { path, operation: 'read' }),
        catch: (error) =>
          error instanceof AgentError ? error : AgentError.toolExecutionFailed('read_file', error),
      });
      const raw = yield* Effect.tryPromise({
        try: () => readFile(filePath),
        catch: (e) => AgentError.toolExecutionFailed('read_file', e),
      });

      if (Option.isSome(obsOpt) && ctx.session.sessionId) {
        obsOpt.value.record(ctx.session.sessionId, filePath, sha256Hex(raw));
      }

      if (raw.length === 0) {
        return '(empty file)';
      }

      const ext = extname(filePath).toLowerCase();
      if (IMAGE_EXTENSIONS.has(ext)) {
        return `Binary image file (${raw.length} bytes). Use view_image to inspect image files visually.`;
      }
      if (isProbablyBinary(raw)) {
        return `Binary file (${raw.length} bytes); cannot display as UTF-8 text.`;
      }

      const content = raw.toString('utf8');
      const lines = content.split('\n');
      const totalLines = lines.length;
      const start = Math.max(0, offset - 1);
      if (start >= totalLines) {
        return `(offset ${offset} exceeds file length of ${totalLines} lines)`;
      }

      const endLimit = Math.min(totalLines, start + limit);
      const outLines: string[] = [];
      let bytesUsed = 0;
      let lastLineIdx = start - 1;

      for (let idx = start; idx < endLimit; idx++) {
        const rawLine = lines[idx]!.replace(/\r$/, '');
        const clipped =
          rawLine.length > MAX_CHARS_PER_LINE
            ? `${rawLine.slice(0, MAX_CHARS_PER_LINE)} ... [line truncated]`
            : rawLine;
        const formatted = `${String(idx + 1).padStart(4, ' ')}| ${clipped}`;
        const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1;
        if (outLines.length > 0 && bytesUsed + lineBytes > MAX_OUTPUT_BYTES) {
          break;
        }
        outLines.push(formatted);
        bytesUsed += lineBytes;
        lastLineIdx = idx;
      }

      const body = outLines.join('\n') || '(empty file)';
      if (lastLineIdx + 1 < totalLines) {
        return `${body}\n\n[Showing lines ${start + 1}-${lastLineIdx + 1} of ${totalLines}; call read_file with offset=${lastLineIdx + 2} to read more]`;
      }
      return body;
    }),
});

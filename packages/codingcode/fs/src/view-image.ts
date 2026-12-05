import { z } from 'zod';
import { readFile } from 'fs/promises';
import { basename, extname, relative } from 'path';
import { Effect } from 'effect';
import { AgentError, type IncomingPart } from '@codingcode/util';
import { findModel } from '@codingcode/model';
import { defineTool } from '@codingcode/tool';
import { resolveFileTarget } from '@codingcode/sandbox';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function detectImageMime(buf: Buffer, filePath: string): string | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const ext = extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  return null;
}

export const viewImageTool = defineTool({
  name: 'view_image',
  concurrencySafe: true,
  compactable: true,
  approval: { action: 'file' },
  describeOperation: (args) => ({
    action: 'file',
    workspace: { paths: args.path ? [args.path] : [], write: false },
  }),
  description:
    'Load a local image file (PNG, JPEG, GIF, WebP) so a vision-capable model can inspect UI screenshots, diagrams, or assets.',
  parameters: z.object({
    path: z.string().min(1).describe('Path to the image file (absolute or relative)'),
  }),
  execute: ({ path }, ctx) =>
    Effect.gen(function* () {
      if (!ctx?.session?.cwd || !ctx.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_PATH_DENIED', 'view_image requires a sandbox project path')
        );
      }
      if (ctx.model) {
        const entry = findModel(ctx.model);
        if (entry && !entry.capabilities.vision) {
          return yield* Effect.fail(
            new AgentError(
              'TOOL_EXECUTION_FAILED',
              `Active model "${ctx.model}" does not support vision inputs`
            )
          );
        }
      }

      const filePath = yield* Effect.tryPromise({
        try: () => resolveFileTarget(ctx.sandboxPolicy!, { path, operation: 'read' }),
        catch: (error) =>
          error instanceof AgentError
            ? error
            : AgentError.toolExecutionFailed('view_image', error),
      });

      const raw = yield* Effect.tryPromise({
        try: () => readFile(filePath),
        catch: (e) => AgentError.toolExecutionFailed('view_image', e),
      });

      if (raw.length > MAX_IMAGE_BYTES) {
        return yield* Effect.fail(
          new AgentError(
            'TOOL_EXECUTION_FAILED',
            `Image exceeds 10MB limit (${raw.length} bytes): ${path}`
          )
        );
      }

      const mime = detectImageMime(raw, filePath);
      if (!mime) {
        return yield* Effect.fail(
          new AgentError(
            'TOOL_EXECUTION_FAILED',
            `Unsupported image format for "${path}" (expected PNG, JPEG, GIF, or WebP)`
          )
        );
      }

      const rel = relative(ctx.session.cwd, filePath) || basename(filePath);
      const parts: IncomingPart[] = [
        { type: 'text', text: `Attached image: ${rel} (${mime}, ${raw.length} bytes)` },
        {
          type: 'media',
          bytes: new Uint8Array(raw),
          filename: basename(filePath),
          declaredMimeType: mime,
        },
      ];
      return parts;
    }),
});

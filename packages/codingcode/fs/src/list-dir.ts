import { z } from 'zod';
import { readdir, stat } from 'fs/promises';
import { join, relative } from 'path';
import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool } from '@codingcode/tool';
import { resolveFileTarget } from '@codingcode/sandbox';

const SKIPPED_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', '.turbo']);

export const listDirTool = defineTool({
  name: 'list_dir',
  concurrencySafe: true,
  compactable: true,
  approval: { action: 'file' },
  describeOperation: (args) => ({
    action: 'file',
    workspace: { paths: [args.path || '.'], write: false },
  }),
  description:
    'List files and directories inside a target directory with bounded depth, showing subdirectories and file sizes.',
  parameters: z.object({
    path: z.string().optional().describe('Directory path to inspect (defaults to project root)'),
    depth: z
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .describe('Directory traversal depth from 1 to 5 (default 2)'),
    max_entries: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe('Maximum entries to return (default 200)'),
  }),
  execute: ({ path = '.', depth = 2, max_entries = 200 }, ctx) =>
    Effect.gen(function* () {
      if (!ctx?.session?.cwd || !ctx.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_PATH_DENIED', 'list_dir requires a sandbox project path')
        );
      }
      const policy = ctx.sandboxPolicy;
      const rootDir = yield* Effect.tryPromise({
        try: () => resolveFileTarget(policy, { path, operation: 'read' }),
        catch: (error) =>
          error instanceof AgentError ? error : AgentError.toolExecutionFailed('list_dir', error),
      });

      return yield* Effect.tryPromise({
        try: async () => {
          const lines: string[] = [];
          let truncated = false;

          const walk = async (dir: string, currentDepth: number): Promise<void> => {
            if (lines.length >= max_entries) {
              truncated = true;
              return;
            }
            const entries = await readdir(dir, { withFileTypes: true });
            entries.sort((a, b) => {
              if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
              return a.name.localeCompare(b.name);
            });

            for (const entry of entries) {
              if (lines.length >= max_entries) {
                truncated = true;
                return;
              }
              const full = join(dir, entry.name);
              let safePath: string;
              try {
                safePath = await resolveFileTarget(policy, { path: full, operation: 'read' });
              } catch {
                continue;
              }
              const rel = (relative(rootDir, safePath) || entry.name).replaceAll('\\', '/');
              if (entry.isDirectory()) {
                lines.push(`${rel}/`);
                if (currentDepth < depth && !SKIPPED_DIRS.has(entry.name)) {
                  await walk(safePath, currentDepth + 1);
                }
              } else {
                let sizeLabel = '';
                try {
                  const st = await stat(safePath);
                  sizeLabel = ` (${st.size} B)`;
                } catch {
                  // ignore stat race
                }
                lines.push(`${rel}${sizeLabel}`);
              }
            }
          };

          await walk(rootDir, 1);
          if (lines.length === 0) return '(empty directory)';
          const header = relative(ctx.session!.cwd, rootDir).replaceAll('\\', '/') || '.';
          const suffix = truncated ? `\n... [truncated at ${max_entries} entries]` : '';
          return `Directory ${header}:\n${lines.join('\n')}${suffix}`;
        },
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('list_dir', e)),
      });
    }),
});

import { z } from 'zod';
import { relative, resolve } from 'node:path';
import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool } from '@codingcode/tool';
import { resolveFileTarget } from '@codingcode/sandbox';
import { DEFAULT_IGNORE_GLOBS, runRipgrep } from './rg.js';

export const globTool = defineTool({
  name: 'search_files',
  concurrencySafe: true,
  description:
    'Find files matching a glob pattern inside the project workspace. Respects .gitignore and excludes node_modules/dist/.git.',
  parameters: z.object({
    pattern: z.string().describe('Glob pattern to match files, e.g. "**/*.ts", "src/**/*.tsx"'),
    path: z
      .string()
      .default('.')
      .describe('Base directory for the search (default: current working directory)'),
    max_results: z
      .number()
      .int()
      .min(1)
      .max(500)
      .default(50)
      .describe('Maximum number of file paths to return'),
  }),
  execute: ({ pattern, path, max_results }, ctx) =>
    Effect.gen(function* () {
      if (!ctx?.session?.cwd || !ctx.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_PATH_DENIED', 'search_files requires a sandbox project path')
        );
      }
      const base = ctx.session.cwd;
      const basePath = yield* Effect.tryPromise({
        try: () => resolveFileTarget(ctx.sandboxPolicy!, { path, operation: 'read' }),
        catch: (error) =>
          error instanceof AgentError
            ? error
            : AgentError.toolExecutionFailed('search_files', error),
      });

      const normalizedPattern = pattern.replace(/\\/g, '/');
      const rgGlob =
        normalizedPattern.startsWith('**/') || normalizedPattern.startsWith('/')
          ? normalizedPattern
          : `/${normalizedPattern}`;
      const candidates: string[] = [];
      const limit = max_results + 1;
      const rgArgs = [
        '--files',
        '--color=never',
        '--no-config',
        '--glob',
        rgGlob,
        ...DEFAULT_IGNORE_GLOBS.flatMap((g) => ['--glob', g]),
      ];

      const runResult = yield* Effect.either(
        Effect.tryPromise({
          try: () =>
            runRipgrep({
              args: rgArgs,
              cwd: basePath,
              signal: ctx.signal,
              onLine: (line) => {
                candidates.push(resolve(basePath, line));
                return candidates.length < limit;
              },
            }),
          catch: (e) =>
            e instanceof AgentError ? e : AgentError.toolExecutionFailed('search_files', e),
        })
      );

      if (runResult._tag === 'Left') {
        const err = runResult.left;
        if (err.code === 'TOOL_NOT_ALLOWED') return yield* Effect.fail(err);
        return `No files matching "${pattern}" in ${relative(base, basePath) || '.'}`;
      }

      const safeFiles = yield* Effect.tryPromise({
        try: async () => {
          const checked: string[] = [];
          for (const file of candidates) {
            try {
              checked.push(
                await resolveFileTarget(ctx.sandboxPolicy!, { path: file, operation: 'read' })
              );
            } catch {
              // Ignore symlink targets escaping sandbox roots.
            }
          }
          return checked;
        },
        catch: (e) => AgentError.toolExecutionFailed('search_files', e),
      });

      if (safeFiles.length === 0) {
        return `No files matching "${pattern}" in ${relative(base, basePath) || '.'}`;
      }

      const hasMore = safeFiles.length > max_results || runResult.right.stoppedEarly;
      const truncated = safeFiles.slice(0, max_results);
      const lines = truncated.map((f) => relative(base, f));

      let out = `Found ${truncated.length}${hasMore ? '+' : ''} file(s) matching "${pattern}"`;
      if (hasMore) out += ` (showing first ${max_results})`;
      return out + '\n' + lines.join('\n');
    }),
});

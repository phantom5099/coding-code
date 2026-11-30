import { z } from 'zod';
import { relative, resolve } from 'node:path';
import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool } from '@codingcode/tool';
import { resolveFileTarget } from '@codingcode/sandbox';
import { DEFAULT_IGNORE_GLOBS, runRipgrep } from './rg.js';

interface RgMatchMessage {
  readonly type: 'match';
  readonly data: {
    readonly path: { readonly text?: string };
    readonly line_number: number;
    readonly lines: { readonly text?: string };
  };
}

export const searchTool = defineTool({
  name: 'search_code',
  concurrencySafe: true,
  description:
    'Search for a text or regex pattern in project files using ripgrep and return matching file paths and line content.',
  parameters: z.object({
    pattern: z.string().describe('Text or regex pattern to search for'),
    glob: z
      .string()
      .default('**/*')
      .describe("File glob pattern to filter which files to search (e.g. 'src/**/*.ts')"),
    max_results: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(30)
      .describe('Maximum number of matches to return'),
  }),
  execute: ({ pattern, glob, max_results }, ctx) =>
    Effect.gen(function* () {
      if (!ctx?.session?.cwd || !ctx.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_PATH_DENIED', 'search_code requires a sandbox project path')
        );
      }
      const base = ctx.session.cwd;
      const basePath = yield* Effect.tryPromise({
        try: () => resolveFileTarget(ctx.sandboxPolicy!, { path: '.', operation: 'read' }),
        catch: (error) =>
          error instanceof AgentError
            ? error
            : AgentError.toolExecutionFailed('search_code', error),
      });

      const rawMatches: Array<{ readonly file: string; readonly line: number; readonly text: string }> =
        [];
      const rgArgs = [
        '--json',
        '--ignore-case',
        '--no-config',
        '--max-filesize',
        '1M',
        '--glob',
        glob,
        ...DEFAULT_IGNORE_GLOBS.flatMap((g) => ['--glob', g]),
        '--',
        pattern,
      ];

      const runResult = yield* Effect.tryPromise({
        try: () =>
          runRipgrep({
            args: rgArgs,
            cwd: basePath,
            signal: ctx.signal,
            onLine: (line) => {
              try {
                const parsed = JSON.parse(line) as { type?: string };
                if (parsed.type !== 'match') return true;
                const match = parsed as RgMatchMessage;
                const fileText = match.data.path.text;
                const lineText = match.data.lines.text;
                if (!fileText || lineText === undefined) return true;
                rawMatches.push({
                  file: resolve(basePath, fileText),
                  line: match.data.line_number,
                  text: lineText.replace(/\r?\n$/, '').trim().slice(0, 120),
                });
                return rawMatches.length < max_results * 2;
              } catch {
                return true;
              }
            },
          }),
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('search_code', e)),
      });

      if (rawMatches.length === 0 && runResult.exitCode === 2 && runResult.stderr.trim()) {
        return yield* Effect.fail(
          AgentError.toolExecutionFailed('search_code', runResult.stderr.trim())
        );
      }

      const verifiedCache = new Map<string, string | null>();
      const results = yield* Effect.tryPromise({
        try: async () => {
          const out: string[] = [];
          for (const m of rawMatches) {
            if (out.length >= max_results) break;
            let resolvedFile = verifiedCache.get(m.file);
            if (resolvedFile === undefined) {
              try {
                resolvedFile = await resolveFileTarget(ctx.sandboxPolicy!, {
                  path: m.file,
                  operation: 'read',
                });
              } catch {
                resolvedFile = null;
              }
              verifiedCache.set(m.file, resolvedFile);
            }
            if (!resolvedFile) continue;
            const relPath = relative(base, resolvedFile);
            out.push(`${relPath}:${m.line}: ${m.text}`);
          }
          return out;
        },
        catch: (e) => AgentError.toolExecutionFailed('search_code', e),
      });

      if (results.length === 0) {
        return `No matches for "${pattern}".`;
      }
      return `Found ${results.length} matches for "${pattern}":\n${results.join('\n')}`;
    }),
});

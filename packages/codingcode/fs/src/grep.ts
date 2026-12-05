import { z } from 'zod';
import { relative, resolve } from 'node:path';
import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool } from '@codingcode/tool';
import { resolveFileTarget } from '@codingcode/sandbox';
import { DEFAULT_IGNORE_GLOBS, runRipgrep } from './rg.js';

interface RgLineMessage {
  readonly type: 'match' | 'context';
  readonly data: {
    readonly path: { readonly text?: string };
    readonly line_number: number;
    readonly lines: { readonly text?: string };
  };
}

export const searchTool = defineTool({
  name: 'search_code',
  concurrencySafe: true,
  compactable: true,
  approval: { action: 'file' },
  describeOperation: (args) => ({
    action: 'file',
    workspace: { paths: [args.path || '.'], write: false },
  }),
  description:
    'Search for a regex or literal text pattern in files using ripgrep, supporting path scoping, case sensitivity, context lines, and output modes.',
  parameters: z.object({
    pattern: z.string().min(1).describe('Text or regex pattern to search for'),
    path: z
      .string()
      .optional()
      .describe('Directory or file path to search within (defaults to project root)'),
    glob: z
      .string()
      .default('**/*')
      .describe("File glob pattern to filter which files to search (e.g. 'src/**/*.ts')"),
    case_sensitive: z
      .boolean()
      .optional()
      .describe('Enable case-sensitive matching (default false)'),
    fixed_strings: z
      .boolean()
      .optional()
      .describe('Treat pattern as literal fixed string rather than regex (default false)'),
    context_lines: z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .describe('Number of context lines before and after each match (0-10, default 0)'),
    output_mode: z
      .enum(['content', 'files_with_matches', 'count'])
      .optional()
      .describe('Output mode: "content" (default), "files_with_matches", or "count"'),
    max_results: z
      .number()
      .int()
      .min(1)
      .max(200)
      .default(30)
      .describe('Maximum number of matches or file entries to return'),
  }),
  execute: (
    {
      pattern,
      path = '.',
      glob,
      case_sensitive = false,
      fixed_strings = false,
      context_lines = 0,
      output_mode = 'content',
      max_results,
    },
    ctx
  ) =>
    Effect.gen(function* () {
      if (!ctx?.session?.cwd || !ctx.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_PATH_DENIED', 'search_code requires a sandbox project path')
        );
      }
      const base = ctx.session.cwd;
      const targetPath = yield* Effect.tryPromise({
        try: () => resolveFileTarget(ctx.sandboxPolicy!, { path, operation: 'read' }),
        catch: (error) =>
          error instanceof AgentError
            ? error
            : AgentError.toolExecutionFailed('search_code', error),
      });

      const rgBaseFlags = [
        ...(case_sensitive ? ['--case-sensitive'] : ['--ignore-case']),
        ...(fixed_strings ? ['--fixed-strings'] : []),
        '--no-config',
        '--max-filesize',
        '1M',
        '--glob',
        glob,
        ...DEFAULT_IGNORE_GLOBS.flatMap((g) => ['--glob', g]),
      ];

      const verifiedCache = new Map<string, string | null>();
      const verifyTarget = async (candidate: string): Promise<string | null> => {
        let resolvedFile = verifiedCache.get(candidate);
        if (resolvedFile === undefined) {
          try {
            resolvedFile = await resolveFileTarget(ctx.sandboxPolicy!, {
              path: candidate,
              operation: 'read',
            });
          } catch {
            resolvedFile = null;
          }
          verifiedCache.set(candidate, resolvedFile);
        }
        return resolvedFile;
      };

      if (output_mode === 'files_with_matches' || output_mode === 'count') {
        const linesRaw: string[] = [];
        const modeFlag = output_mode === 'files_with_matches' ? '--files-with-matches' : '--count';
        const runResult = yield* Effect.tryPromise({
          try: () =>
            runRipgrep({
              args: [modeFlag, '--color=never', ...rgBaseFlags, '--', pattern, targetPath],
              cwd: base,
              signal: ctx.signal,
              onLine: (line) => {
                if (line.trim()) linesRaw.push(line.trim());
                return linesRaw.length < max_results * 2;
              },
            }),
          catch: (e) =>
            e instanceof AgentError ? e : AgentError.toolExecutionFailed('search_code', e),
        });

        if (linesRaw.length === 0 && runResult.exitCode === 2 && runResult.stderr.trim()) {
          return yield* Effect.fail(
            AgentError.toolExecutionFailed('search_code', runResult.stderr.trim())
          );
        }

        const out = yield* Effect.tryPromise({
          try: async () => {
            const rows: string[] = [];
            for (const entry of linesRaw) {
              if (rows.length >= max_results) break;
              if (output_mode === 'files_with_matches') {
                const safe = await verifyTarget(resolve(base, entry));
                if (!safe) continue;
                rows.push(relative(base, safe).replaceAll('\\', '/') || safe);
              } else {
                const sepIdx = entry.lastIndexOf(':');
                const filePart = sepIdx > 0 ? entry.slice(0, sepIdx) : entry;
                const countPart = sepIdx > 0 ? entry.slice(sepIdx + 1) : '1';
                const safe = await verifyTarget(resolve(base, filePart));
                if (!safe) continue;
                rows.push(`${relative(base, safe).replaceAll('\\', '/') || safe}: ${countPart}`);
              }
            }
            return rows;
          },
          catch: (e) => AgentError.toolExecutionFailed('search_code', e),
        });

        if (out.length === 0) return `No matches for "${pattern}".`;
        return `Found ${out.length} file(s) matching "${pattern}":\n${out.join('\n')}`;
      }

      const rawEntries: Array<{
        readonly kind: 'match' | 'context';
        readonly file: string;
        readonly line: number;
        readonly text: string;
      }> = [];
      let matchCount = 0;

      const rgArgs = [
        '--json',
        ...(context_lines > 0 ? ['-C', String(context_lines)] : []),
        ...rgBaseFlags,
        '--',
        pattern,
        targetPath,
      ];

      const runResult = yield* Effect.tryPromise({
        try: () =>
          runRipgrep({
            args: rgArgs,
            cwd: base,
            signal: ctx.signal,
            onLine: (line) => {
              try {
                const parsed = JSON.parse(line) as { type?: string };
                if (parsed.type !== 'match' && parsed.type !== 'context') return true;
                const msg = parsed as RgLineMessage;
                const fileText = msg.data.path.text;
                const lineText = msg.data.lines.text;
                if (!fileText || lineText === undefined) return true;
                if (msg.type === 'match') matchCount++;
                rawEntries.push({
                  kind: msg.type,
                  file: resolve(base, fileText),
                  line: msg.data.line_number,
                  text: lineText.replace(/\r?\n$/, '').trimEnd().slice(0, 240),
                });
                return matchCount < max_results * 2;
              } catch {
                return true;
              }
            },
          }),
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('search_code', e)),
      });

      if (rawEntries.length === 0 && runResult.exitCode === 2 && runResult.stderr.trim()) {
        return yield* Effect.fail(
          AgentError.toolExecutionFailed('search_code', runResult.stderr.trim())
        );
      }

      const results = yield* Effect.tryPromise({
        try: async () => {
          const out: string[] = [];
          let acceptedMatches = 0;
          for (const entry of rawEntries) {
            if (entry.kind === 'match' && acceptedMatches >= max_results) break;
            const resolvedFile = await verifyTarget(entry.file);
            if (!resolvedFile) continue;
            if (entry.kind === 'match') acceptedMatches++;
            const relPath = relative(base, resolvedFile).replaceAll('\\', '/') || resolvedFile;
            const sep = entry.kind === 'match' ? ':' : '-';
            out.push(`${relPath}${sep}${entry.line}${sep} ${entry.text.trim()}`);
          }
          return { lines: out, acceptedMatches };
        },
        catch: (e) => AgentError.toolExecutionFailed('search_code', e),
      });

      if (results.acceptedMatches === 0) {
        return `No matches for "${pattern}".`;
      }
      return `Found ${results.acceptedMatches} matches for "${pattern}":\n${results.lines.join('\n')}`;
    }),
});

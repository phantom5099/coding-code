import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rgPath as rawRgPath } from '@vscode/ripgrep';
import { AgentError } from '@codingcode/util';

export const DEFAULT_IGNORE_GLOBS: readonly string[] = [
  '!.git/**',
  '!**/node_modules/**',
  '!**/dist/**',
  '!**/dist-test/**',
  '!*.lockb',
  '!*.lock',
  '!*.min.js',
];

export function resolveRipgrepPath(): string {
  const unpacked = rawRgPath.replace(/\bapp\.asar\b/, 'app.asar.unpacked');
  if (unpacked !== rawRgPath && existsSync(unpacked)) return unpacked;
  return rawRgPath;
}

export interface RunRipgrepOptions {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Return false to stop early and terminate ripgrep immediately. */
  readonly onLine: (line: string) => boolean | void;
}

export interface RunRipgrepResult {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly stoppedEarly: boolean;
}

export function runRipgrep(opts: RunRipgrepOptions): Promise<RunRipgrepResult> {
  const { args, cwd, signal, timeoutMs = 15_000, onLine } = opts;
  return new Promise<RunRipgrepResult>((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new AgentError('TOOL_NOT_ALLOWED', 'Search aborted'));
      return;
    }

    const proc = spawn(resolveRipgrepPath(), args, {
      cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let buffer = '';
    let stderr = '';
    let settled = false;
    let stoppedEarly = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const finishOk = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ exitCode, stderr, stoppedEarly });
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const onAbort = () => {
      proc.kill();
      finishErr(new AgentError('TOOL_NOT_ALLOWED', 'Search aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      proc.kill();
      finishErr(new AgentError('TOOL_EXECUTION_FAILED', `Search timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const flushLine = (line: string) => {
      if (stoppedEarly || !line) return;
      const keepGoing = onLine(line);
      if (keepGoing === false) {
        stoppedEarly = true;
        proc.kill();
      }
    };

    proc.stdout.on('data', (chunk: Buffer) => {
      if (stoppedEarly) return;
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        flushLine(line);
        if (stoppedEarly) break;
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 16_000) stderr += chunk.toString('utf8');
    });

    proc.on('error', (err) => {
      finishErr(AgentError.toolExecutionFailed('ripgrep', err));
    });

    proc.on('close', (code) => {
      if (!stoppedEarly && buffer) flushLine(buffer);
      finishOk(code);
    });
  });
}

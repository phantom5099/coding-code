import { z } from 'zod';
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { delimiter, join } from 'path';
import { Effect, Option } from 'effect';
import { defineTool } from '@codingcode/tool';
import { AgentError } from '@codingcode/util';
import {
  localSandboxProvider,
  resolveFileTarget,
  type DangerousOperation,
} from '@codingcode/sandbox';
import { JobRegistryService, detectSandboxDenialHint } from '@codingcode/jobs';

const HEAD_BUDGET_BYTES = 15 * 1024;
const TAIL_BUDGET_BYTES = 45 * 1024;
const PROMOTE_BUFFER_CAP = 256 * 1024;

let cachedWinShell: 'pwsh' | 'powershell' | 'cmd' | null = null;

function detectWindowsShell(): 'pwsh' | 'powershell' | 'cmd' {
  if (cachedWinShell) return cachedWinShell;
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  if (pathDirs.some((dir) => existsSync(join(dir, 'pwsh.exe')))) {
    cachedWinShell = 'pwsh';
    return cachedWinShell;
  }
  const sysRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const psDefault = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (
    existsSync(psDefault) ||
    pathDirs.some((dir) => existsSync(join(dir, 'powershell.exe')))
  ) {
    cachedWinShell = 'powershell';
    return cachedWinShell;
  }
  cachedWinShell = 'cmd';
  return cachedWinShell;
}

function buildShellArgv(command: string): string[] {
  if (process.platform === 'win32') {
    const kind = detectWindowsShell();
    if (kind === 'pwsh') {
      const prelude =
        '$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ';
      return ['pwsh.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', prelude + command];
    }
    if (kind === 'powershell') {
      const prelude =
        "$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $PSDefaultParameterValues['Out-File:Encoding']='utf8'; ";
      return [
        'powershell.exe',
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        prelude + command,
      ];
    }
    return ['cmd.exe', '/d', '/s', '/c', command];
  }
  const shell = process.env.SHELL || '/bin/sh';
  return [shell, '-lc', command];
}

class HeadTailCollector {
  private head: Buffer = Buffer.alloc(0);
  private tail: Buffer = Buffer.alloc(0);
  private total = 0;

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.total += chunk.length;
    if (this.head.length < HEAD_BUDGET_BYTES) {
      const needed = HEAD_BUDGET_BYTES - this.head.length;
      const headPart = chunk.subarray(0, needed);
      this.head = this.head.length === 0 ? Buffer.from(headPart) : Buffer.concat([this.head, headPart]);
      const rest = chunk.subarray(headPart.length);
      if (rest.length > 0) this.appendTail(rest);
      return;
    }
    this.appendTail(chunk);
  }

  private appendTail(chunk: Buffer): void {
    if (chunk.length >= TAIL_BUDGET_BYTES) {
      this.tail = Buffer.from(chunk.subarray(chunk.length - TAIL_BUDGET_BYTES));
      return;
    }
    const combined = this.tail.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.tail, chunk]);
    this.tail =
      combined.length > TAIL_BUDGET_BYTES
        ? Buffer.from(combined.subarray(combined.length - TAIL_BUDGET_BYTES))
        : combined;
  }

  render(): string {
    if (this.total === 0) return '';
    const dropped = this.total - this.head.length - this.tail.length;
    if (dropped <= 0) {
      return Buffer.concat([this.head, this.tail]).toString('utf8');
    }
    return `${this.head.toString('utf8')}\n... [truncated ${dropped} bytes] ...\n${this.tail.toString('utf8')}`;
  }
}

const bashParams = z.object({
  command: z.string().describe('The shell command to execute'),
  cwd: z.string().optional().describe('Working directory (defaults to project root)'),
  timeout_ms: z
    .number()
    .int()
    .default(30000)
    .describe('Foreground wait timeout in milliseconds before promoting to a background job'),
  run_in_background: z
    .boolean()
    .optional()
    .describe('Start immediately as a background job and return its job_id'),
  sandbox_permissions: z
    .enum(['use_default', 'require_escalated'])
    .optional()
    .describe(
      'Sandbox execution level: "use_default" runs inside workspace-write + no-network sandbox; "require_escalated" requests user confirmation for full host/network access'
    ),
  justification: z
    .string()
    .optional()
    .describe('Short reason shown to the user when sandbox_permissions="require_escalated"'),
});

export const bashTool = defineTool({
  name: 'execute_command',
  concurrencySafe: false,
  compactable: true,
  includeInMemory: true,
  approval: { action: 'exec', requiresConfirmation: true },
  describeOperation: (args) => {
    const command = args.command ?? '';
    const dangerous: DangerousOperation[] = [];
    if (
      /(curl|wget|Invoke-WebRequest)[^\n]*(\||;|&&)[^\n]*(sh|bash|powershell|pwsh|iex)\b/i.test(
        command
      )
    ) {
      dangerous.push('remote_code_fetch');
    }
    const requireEscalated = args.sandbox_permissions === 'require_escalated';
    return {
      action: 'exec',
      requiresConfirmation: true,
      ...(requireEscalated ? { requireEscalated: true } : {}),
      ...(args.justification ? { justification: args.justification } : {}),
      ...(args.cwd ? { workspace: { paths: [args.cwd], write: false } } : {}),
      dangerous,
    };
  },
  description:
    'Execute a shell command in PowerShell (Windows) or $SHELL (POSIX). Runs in a workspace-write, no-network sandbox by default; set sandbox_permissions="require_escalated" with justification only when network or outside-workspace write access is needed. Long-running commands can use run_in_background=true or are promoted to background jobs on timeout.',
  parameters: bashParams,
  execute: (args, ctx) => {
    const {
      command,
      cwd,
      timeout_ms,
      run_in_background = false,
      sandbox_permissions = 'use_default',
    } = args;
    const escalated =
      sandbox_permissions === 'require_escalated' ||
      ctx?.sandboxPolicy?.mode === 'danger-full-access' ||
      ctx?.sandboxPolicy?.mode === 'unrestricted';

    return Effect.gen(function* () {
      if (!ctx?.session?.cwd || !ctx.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_UNAVAILABLE', 'execute_command requires a sandbox policy')
        );
      }
      const sessionLoc = ctx.session;
      const jobRegistryOpt = yield* Effect.serviceOption(JobRegistryService);
      if (run_in_background && Option.isNone(jobRegistryOpt)) {
        return yield* Effect.fail(
          new AgentError('TOOL_EXECUTION_FAILED', 'Background job registry is unavailable')
        );
      }

      const workDir = yield* Effect.tryPromise({
        try: () => resolveFileTarget(ctx.sandboxPolicy!, { path: cwd || '.', operation: 'read' }),
        catch: (error) =>
          error instanceof AgentError
            ? error
            : AgentError.toolExecutionFailed('execute_command', error),
      });

      const shellArgv = buildShellArgv(command);
      const confined = yield* localSandboxProvider.confine(shellArgv, ctx.sandboxPolicy);
      if (ctx.sandboxPolicy.enforcement === 'required' && confined.enforcement === 'disabled') {
        yield* Effect.tryPromise({
          try: () => confined.cleanup?.() ?? Promise.resolve(),
          catch: () => undefined,
        }).pipe(Effect.ignore);
        return yield* Effect.fail(
          new AgentError(
            'SANDBOX_UNAVAILABLE',
            'The command sandbox did not provide process confinement'
          )
        );
      }

      let cleanupOwnedByCaller = true;

      return yield* Effect.gen(function* () {
        if (run_in_background && Option.isSome(jobRegistryOpt)) {
          const [program, ...argv] = confined.argv;
          const proc = spawn(program!, argv, {
            shell: false,
            cwd: workDir,
            env: confined.env ?? process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          const summary = yield* jobRegistryOpt.value.adopt({
            owner: sessionLoc,
            command,
            cwd: workDir,
            proc,
            cleanup: confined.cleanup,
            denialSignatures: confined.denialSignatures,
            escalated,
          });
          cleanupOwnedByCaller = false;
          return [
            `Started background job: ${summary.jobId}`,
            `Command: ${command}`,
            `Working directory: ${workDir}`,
            `Use job_output(job_id="${summary.jobId}", wait=true) to read output or wait, or job_kill(job_id="${summary.jobId}") to stop it. Settlement notifications will also arrive automatically.`,
          ].join('\n');
        }

        type ExecDone =
          | { readonly kind: 'closed'; readonly text: string }
          | {
              readonly kind: 'timeout';
              readonly proc: ReturnType<typeof spawn>;
              readonly chunks: Buffer[];
              readonly preview: string;
            };

        const outcome = yield* Effect.async<ExecDone, AgentError>((resume) => {
          const [program, ...argv] = confined.argv;
          const proc = spawn(program!, argv, {
            shell: false,
            cwd: workDir,
            env: confined.env ?? process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });

          const stdoutCollector = new HeadTailCollector();
          const stderrCollector = new HeadTailCollector();
          const recentChunks: Buffer[] = [];
          let recentBytes = 0;
          let finished = false;

          const recordChunk = (buf: Buffer) => {
            recentChunks.push(buf);
            recentBytes += buf.length;
            while (recentBytes > PROMOTE_BUFFER_CAP && recentChunks.length > 1) {
              const dropped = recentChunks.shift()!;
              recentBytes -= dropped.length;
            }
          };

          const onStdout = (data: Buffer) => {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
            stdoutCollector.append(buf);
            recordChunk(buf);
          };
          const onStderr = (data: Buffer) => {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
            stderrCollector.append(buf);
            recordChunk(buf);
          };

          const onAbort = () => {
            try {
              proc.kill();
            } catch {
              // ignore
            }
          };

          const detachListeners = () => {
            ctx.signal?.removeEventListener('abort', onAbort);
            proc.stdout?.removeListener?.('data', onStdout);
            proc.stderr?.removeListener?.('data', onStderr);
            proc.removeListener('close', onClose);
            proc.removeListener('error', onError);
          };

          const onClose = (code: number | null) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            detachListeners();
            const stdout = stdoutCollector.render();
            const stderr = stderrCollector.render();
            const hint =
              code !== 0
                ? detectSandboxDenialHint(
                    `${stdout}\n${stderr}`,
                    confined.denialSignatures,
                    escalated
                  )
                : '';
            const rendered =
              [
                `Exit code: ${code ?? 'null'}`,
                stdout ? `Stdout:\n${stdout}` : '',
                stderr ? `Stderr:\n${stderr}` : '',
                hint,
              ]
                .filter(Boolean)
                .join('\n') || '(no output)';
            resume(Effect.succeed({ kind: 'closed', text: rendered }));
          };

          const onError = (err: Error) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            detachListeners();
            resume(
              Effect.fail(
                new AgentError(
                  'TOOL_EXECUTION_FAILED',
                  `Command failed to start: ${err.message}`,
                  { cause: err }
                )
              )
            );
          };

          ctx.signal?.addEventListener('abort', onAbort, { once: true });
          proc.stdout?.on('data', onStdout);
          proc.stderr?.on('data', onStderr);
          proc.on('close', onClose);
          proc.on('error', onError);

          const timer = setTimeout(() => {
            if (finished) return;
            finished = true;
            detachListeners();
            const stdout = stdoutCollector.render();
            const stderr = stderrCollector.render();
            const preview = [stdout ? `Stdout:\n${stdout}` : '', stderr ? `Stderr:\n${stderr}` : '']
              .filter(Boolean)
              .join('\n');
            resume(
              Effect.succeed({
                kind: 'timeout',
                proc,
                chunks: recentChunks,
                preview,
              })
            );
          }, timeout_ms);

          return Effect.sync(() => {
            if (!finished) {
              finished = true;
              clearTimeout(timer);
              detachListeners();
              try {
                proc.kill();
              } catch {
                // ignore
              }
            }
          });
        });

        if (outcome.kind === 'closed') {
          return outcome.text;
        }

        if (Option.isSome(jobRegistryOpt)) {
          const adopted = yield* Effect.either(
            jobRegistryOpt.value.adopt({
              owner: sessionLoc,
              command,
              cwd: workDir,
              proc: outcome.proc,
              initialChunks: outcome.chunks,
              cleanup: confined.cleanup,
              denialSignatures: confined.denialSignatures,
              escalated,
            })
          );
          if (adopted._tag === 'Right') {
            cleanupOwnedByCaller = false;
            return [
              `Command still running after ${timeout_ms}ms; promoted to background job ${adopted.right.jobId}.`,
              `Use job_output(job_id="${adopted.right.jobId}", wait=true) to keep waiting or read new output, or job_kill(job_id="${adopted.right.jobId}") to stop it.`,
              outcome.preview
                ? `Output captured so far:\n${outcome.preview}`
                : '(no output captured yet)',
            ].join('\n');
          }
        }

        try {
          outcome.proc.kill();
        } catch {
          // ignore
        }
        return [
          `Command timed out after ${timeout_ms}ms`,
          outcome.preview || '(no output)',
        ].join('\n');
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            cleanupOwnedByCaller
              ? Effect.promise(() => confined.cleanup?.() ?? Promise.resolve()).pipe(Effect.ignore)
              : Effect.void
          )
        )
      );
    });
  },
});

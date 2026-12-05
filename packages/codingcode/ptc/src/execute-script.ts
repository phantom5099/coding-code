import { z } from 'zod';
import { spawn } from 'node:child_process';
import * as nodeModule from 'node:module';
import { createInterface } from 'node:readline';
import { Effect } from 'effect';
import { AgentError, normalizeToolReturn, textOf } from '@codingcode/util';
import { localSandboxProvider, type SandboxPolicy } from '@codingcode/sandbox';
import { defineTool, type ToolDefinition, type ToolExecCtx } from '@codingcode/tool';
import { createReadFileTool, globTool, listDirTool, searchTool } from '@codingcode/fs';

const readFileTool = createReadFileTool();

const MAX_TOOL_CALLS = 200;
const MAX_OUTPUT_BYTES = 30 * 1024;
const RPC_REQ_PREFIX = '__CC_PTC_REQ__:';

interface RpcRequestMessage {
  readonly id: number;
  readonly method: 'readFile' | 'listDir' | 'searchCode' | 'searchFiles';
  readonly params: Record<string, unknown>;
}

function buildTranspiledFunctionExpr(rawCode: string): string {
  const wrapped = `(async function(tools: any) {\n${rawCode}\n})`;
  const mod = nodeModule as {
    stripTypeScriptTypes?: (
      code: string,
      options?: { mode?: 'strip' | 'transform' }
    ) => string;
  };
  if (typeof mod.stripTypeScriptTypes === 'function') {
    try {
      return mod.stripTypeScriptTypes(wrapped, { mode: 'strip' });
    } catch {
      return `(async function(tools) {\n${rawCode}\n})`;
    }
  }
  return `(async function(tools) {\n${rawCode}\n})`;
}

const CHILD_BOOTSTRAP = `
const readline = require('node:readline');
const REQ_PREFIX = ${JSON.stringify(RPC_REQ_PREFIX)};
const pending = new Map();
let nextId = 1;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  try {
    const msg = JSON.parse(line);
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || 'PTC tool call failed'));
  } catch {}
});

function callHost(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    process.stdout.write(REQ_PREFIX + JSON.stringify({ id, method, params: params || {} }) + '\\n');
  });
}

const tools = Object.freeze({
  readFile: (params) => callHost('readFile', typeof params === 'string' ? { path: params } : params),
  listDir: (params) => callHost('listDir', typeof params === 'string' ? { path: params } : params),
  searchCode: (params) => callHost('searchCode', typeof params === 'string' ? { pattern: params } : params),
  searchFiles: (params) => callHost('searchFiles', typeof params === 'string' ? { pattern: params } : params),
});

(async () => {
  const fnExpr = Buffer.from(process.env.CODINGCODE_PTC_SCRIPT_B64 || '', 'base64').toString('utf8');
  const fn = (0, eval)(fnExpr);
  const result = await fn(tools);
  if (result !== undefined) {
    const formatted = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    if (formatted) process.stdout.write(formatted + '\\n');
  }
  rl.close();
  process.exit(0);
})().catch((err) => {
  process.stderr.write((err && err.stack ? err.stack : String(err)) + '\\n');
  rl.close();
  process.exit(1);
});
`;

function toReadOnlyPolicy(base: SandboxPolicy): SandboxPolicy {
  return {
    ...base,
    mode: 'read-only',
    additionalWritableRoots: [],
    network: {
      mode: 'none',
      hosts: [],
      ports: [],
    },
  };
}

async function dispatchReadOnlyRpc(
  req: RpcRequestMessage,
  roCtx: ToolExecCtx
): Promise<string> {
  const p = req.params ?? {};
  let eff: Effect.Effect<unknown, AgentError>;
  switch (req.method) {
    case 'readFile':
      eff = readFileTool.execute(
        readFileTool.parameters.parse({
          path: p.path,
          ...(p.offset !== undefined ? { offset: p.offset } : {}),
          ...(p.limit !== undefined ? { limit: p.limit } : {}),
        }) as Parameters<typeof readFileTool.execute>[0],
        roCtx
      );
      break;
    case 'listDir':
      eff = listDirTool.execute(
        listDirTool.parameters.parse(p) as Parameters<typeof listDirTool.execute>[0],
        roCtx
      );
      break;
    case 'searchCode':
      eff = searchTool.execute(
        searchTool.parameters.parse(p) as Parameters<typeof searchTool.execute>[0],
        roCtx
      );
      break;
    case 'searchFiles':
      eff = globTool.execute(
        globTool.parameters.parse(p) as Parameters<typeof globTool.execute>[0],
        roCtx
      );
      break;
    default:
      throw new AgentError('TOOL_NOT_ALLOWED', `Unsupported PTC method: ${String(req.method)}`);
  }
  const raw = await Effect.runPromise(eff);
  return textOf(normalizeToolReturn(raw as Parameters<typeof normalizeToolReturn>[0]));
}

const executeScriptParams = z.object({
  code: z
    .string()
    .min(1)
    .describe(
      'Async JavaScript/TypeScript function body. Use `await tools.readFile({ path })`, `await tools.listDir({ path })`, `await tools.searchCode({ pattern, glob })`, `await tools.searchFiles({ pattern })`, and `console.log(...)` or `return ...`.'
    ),
  timeout_ms: z
    .number()
    .int()
    .min(500)
    .max(120_000)
    .optional()
    .describe('Script timeout in milliseconds (default 30000)'),
});

export const executeScriptTool = defineTool({
  name: 'execute_script',
  concurrencySafe: true,
  compactable: true,
  deferLoading: true,
  approval: { action: 'other' },
  description:
    'Run a sandboxed read-only JavaScript/TypeScript orchestration script that can call read-only codebase tools (`tools.readFile`, `tools.listDir`, `tools.searchCode`, `tools.searchFiles`) up to 200 times and return aggregated findings without polluting context.',
  parameters: executeScriptParams,
  execute: ({ code, timeout_ms = 30_000 }, ctx) =>
    Effect.gen(function* () {
      if (!ctx?.session?.cwd || !ctx.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_UNAVAILABLE', 'execute_script requires a sandbox policy')
        );
      }

      const roPolicy = toReadOnlyPolicy(ctx.sandboxPolicy);
      const roCtx: ToolExecCtx = {
        ...ctx,
        sandboxPolicy: roPolicy,
      };

      const strippedFnExpr = buildTranspiledFunctionExpr(code);
      const argv = [process.execPath, '-e', CHILD_BOOTSTRAP];
      const confined = yield* localSandboxProvider.confine(argv, roPolicy);
      if (ctx.sandboxPolicy.enforcement === 'required' && confined.enforcement === 'disabled') {
        yield* Effect.promise(() => confined.cleanup?.() ?? Promise.resolve()).pipe(Effect.ignore);
        return yield* Effect.fail(
          new AgentError(
            'SANDBOX_UNAVAILABLE',
            'execute_script requires OS sandbox confinement'
          )
        );
      }

      return yield* Effect.async<string, AgentError>((resume) => {
        const [program, ...procArgs] = confined.argv;
        const env = {
          ...(confined.env ?? process.env),
          CODINGCODE_PTC_SCRIPT_B64: Buffer.from(strippedFnExpr, 'utf8').toString('base64'),
        };
        const proc = spawn(program!, procArgs, {
          shell: false,
          cwd: ctx.session!.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });

        let toolCallsUsed = 0;
        let outBytes = 0;
        let truncated = false;
        const stdoutLines: string[] = [];
        let stderrBuf = '';
        let finished = false;

        const appendOutLine = (line: string) => {
          if (truncated) return;
          const b = Buffer.byteLength(line, 'utf8') + 1;
          if (outBytes + b > MAX_OUTPUT_BYTES) {
            const remain = Math.max(0, MAX_OUTPUT_BYTES - outBytes);
            if (remain > 0) stdoutLines.push(line.slice(0, remain));
            truncated = true;
            return;
          }
          stdoutLines.push(line);
          outBytes += b;
        };

        const rl = createInterface({ input: proc.stdout!, crlfDelay: Infinity });
        rl.on('line', (line) => {
          if (!line.startsWith(RPC_REQ_PREFIX)) {
            appendOutLine(line);
            return;
          }
          const jsonText = line.slice(RPC_REQ_PREFIX.length);
          let parsed: RpcRequestMessage;
          try {
            parsed = JSON.parse(jsonText) as RpcRequestMessage;
          } catch {
            return;
          }

          toolCallsUsed++;
          if (toolCallsUsed > MAX_TOOL_CALLS) {
            proc.stdin?.write(
              `${JSON.stringify({
                id: parsed.id,
                ok: false,
                error: `Exceeded maximum of ${MAX_TOOL_CALLS} tool calls in execute_script`,
              })}\n`
            );
            return;
          }

          void dispatchReadOnlyRpc(parsed, roCtx)
            .then((result) => {
              if (!proc.stdin?.destroyed) {
                proc.stdin?.write(`${JSON.stringify({ id: parsed.id, ok: true, result })}\n`);
              }
            })
            .catch((err) => {
              if (!proc.stdin?.destroyed) {
                proc.stdin?.write(
                  `${JSON.stringify({
                    id: parsed.id,
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                  })}\n`
                );
              }
            });
        });

        proc.stderr?.on('data', (chunk: Buffer) => {
          if (stderrBuf.length < 16_384) {
            stderrBuf += chunk.toString('utf8');
          }
        });

        const onAbort = () => {
          try {
            proc.kill();
          } catch {
            // ignore
          }
        };
        ctx.signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
          if (finished) return;
          finished = true;
          ctx.signal?.removeEventListener('abort', onAbort);
          rl.close();
          try {
            proc.kill();
          } catch {
            // ignore
          }
          resume(
            Effect.fail(
              new AgentError(
                'TOOL_EXECUTION_FAILED',
                `execute_script timed out after ${timeout_ms}ms`
              )
            )
          );
        }, timeout_ms);

        proc.on('error', (err) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          ctx.signal?.removeEventListener('abort', onAbort);
          rl.close();
          resume(Effect.fail(AgentError.toolExecutionFailed('execute_script', err)));
        });

        proc.on('close', (exitCode) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          ctx.signal?.removeEventListener('abort', onAbort);
          rl.close();
          const out = stdoutLines.join('\n').trim();
          const truncNotice = truncated ? `\n... [truncated at ${MAX_OUTPUT_BYTES} bytes]` : '';
          if (exitCode !== 0) {
            resume(
              Effect.fail(
                new AgentError(
                  'TOOL_EXECUTION_FAILED',
                  `execute_script exited with code ${exitCode ?? 'null'}:\n${stderrBuf.trim() || out || '(no error output)'}`
                )
              )
            );
            return;
          }
          resume(
            Effect.succeed(
              `${out || '(script completed with no output)'}${truncNotice}\n\n[PTC stats: ${toolCallsUsed} read-only tool call(s)]`
            )
          );
        });
      }).pipe(
        Effect.ensuring(
          Effect.promise(() => confined.cleanup?.() ?? Promise.resolve()).pipe(Effect.ignore)
        )
      );
    }),
});

export const PTC_TOOLS: readonly ToolDefinition<any>[] = [executeScriptTool];

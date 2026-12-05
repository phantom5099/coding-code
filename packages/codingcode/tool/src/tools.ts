import { Layer, Effect } from 'effect';
import { createHash } from 'node:crypto';
import {
  AgentError,
  normalizeToolReturn,
  stableJson,
  textOf,
  type IncomingPart,
} from '@codingcode/util';
import { HOOK_POINT, HookService } from '@codingcode/hook';
import type { ToolCall, ToolDescription } from '@codingcode/model';
import type { McpToolSpec } from '@codingcode/mcp';
import { sessionLocatorOf } from '@codingcode/session';
import type {
  ExecuteToolBatchRequest,
  ParsedToolCall,
  PrepareToolBatchRequest,
  PrepareToolsOptions,
  PreparedToolBatch,
  PreparedToolCall,
  ToolBatchContext,
  ToolCatalog,
  ToolExecCtx,
  ToolLookup,
  ToolResult,
} from './types.js';
import { resolveSandboxPolicy } from '@codingcode/sandbox';
import { ToolExecutorService, ToolRegistryService } from './port.js';
import { createToolCatalog } from './catalog.js';

/** 批次上下文 + 已就绪调用 → 单工具执行上下文（投影 SessionLocator，隔离 currentTurnId） */
function toToolCtx(batch: ToolBatchContext, prepared: PreparedToolCall): ToolExecCtx {
  return {
    session: sessionLocatorOf(batch.session),
    ...(batch.signal !== undefined ? { signal: batch.signal } : {}),
    ...(batch.agentName !== undefined ? { agentName: batch.agentName } : {}),
    callId: prepared.call.id,
    sandboxPolicy: prepared.sandboxPolicy,
    ...(batch.permissionMode !== undefined ? { permissionMode: batch.permissionMode } : {}),
    ...(batch.sandbox !== undefined ? { sandbox: batch.sandbox } : {}),
    model: batch.model,
  };
}

function argsHash(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

export const ToolExecutorLayer = Layer.effect(
  ToolExecutorService,
  Effect.gen(function* () {
    const hooks = yield* HookService;
    const registry = yield* ToolRegistryService;
    const activatedBySession = new Map<string, Set<string>>();
    const catalogBySession = new Map<string, ToolCatalog>();

    function activatedSetFor(sessionId: string): Set<string> {
      let set = activatedBySession.get(sessionId);
      if (!set) {
        set = new Set<string>();
        activatedBySession.set(sessionId, set);
      }
      return set;
    }

    function parseCall(
      toolCall: ToolCall,
      toolLookup: ToolLookup
    ): Effect.Effect<ParsedToolCall, AgentError> {
      return Effect.gen(function* () {
        const runner = toolLookup(toolCall.name);
        if (!runner) return yield* Effect.fail(AgentError.toolNotFound(toolCall.name));
        const parsedArgs = yield* Effect.try({
          try: () => runner.parse(toolCall.arguments ?? {}),
          catch: (error) => AgentError.toolExecutionFailed(toolCall.name, error),
        });
        return {
          call: toolCall,
          runner,
          parsedArgs,
          argsHash: argsHash(parsedArgs),
          operation: runner.describeOperation(parsedArgs),
        };
      });
    }

    function prepareBatch(req: PrepareToolBatchRequest): Effect.Effect<PreparedToolBatch> {
      const { toolCalls, context: ctx, toolLookup } = req;
      return Effect.gen(function* () {
        const prepared: PreparedToolCall[] = [];
        const denied: ToolResult[] = [];
        const escalations: PreparedToolBatch['escalations'] = [];
        if (!ctx.session.cwd) {
          return {
            prepared,
            denied: toolCalls.map((call) => ({
              status: 'denied' as const,
              id: call.id,
              name: call.name,
              reason: 'projectPath is required for sandboxed execution',
            })),
            escalations,
          };
        }
        for (const call of toolCalls) {
          const parsed = yield* Effect.either(parseCall(call, toolLookup));
          if (parsed._tag === 'Left') {
            denied.push({
              status: 'denied',
              id: call.id,
              name: call.name,
              reason: parsed.left.message,
            });
            continue;
          }
          const resolution = resolveSandboxPolicy({
            projectPath: ctx.session.cwd,
            sessionId: ctx.session.sessionId,
            permissionMode: ctx.permissionMode ?? 'askBeforeExec',
            requestedMode: ctx.sandbox?.mode,
            parentPolicy: ctx.sandbox?.policy,
            additionalReadableRoots: ctx.sandbox?.additionalReadableRoots,
            additionalWritableRoots: ctx.sandbox?.additionalWritableRoots,
            operation: parsed.right.operation,
            call: {
              callId: call.id,
              toolName: call.name,
              argsHash: parsed.right.argsHash,
            },
          });
          if (resolution.kind === 'deny') {
            denied.push({
              status: 'denied',
              id: call.id,
              name: call.name,
              reason: resolution.reason,
            });
            continue;
          }
          if (resolution.kind === 'escalation') {
            escalations.push({
              prepared: { ...parsed.right, sandboxPolicy: resolution.policy },
              request: resolution.request,
            });
            continue;
          }
          prepared.push({ ...parsed.right, sandboxPolicy: resolution.policy });
        }
        return { prepared, denied, escalations };
      });
    }

    function executePrepared(
      prepared: PreparedToolCall,
      batchCtx: ToolBatchContext
    ): Effect.Effect<{ output: string; parts?: readonly IncomingPart[] }, AgentError> {
      return Effect.gen(function* () {
        const { call, runner, parsedArgs } = prepared;
        yield* hooks.emit(HOOK_POINT.TOOL_EXECUTE_BEFORE, {
          toolName: call.name,
          args: parsedArgs,
          sessionId: batchCtx.session.sessionId,
          turnId: batchCtx.session.currentTurnId,
          projectPath: batchCtx.session.cwd,
          callId: call.id,
        });

        const start = Date.now();
        const ctx = toToolCtx(batchCtx, prepared);
        let toolEffect = runner.execute(parsedArgs, ctx);

        if (batchCtx.signal) {
          if (batchCtx.signal.aborted) {
            return yield* Effect.fail(new AgentError('TOOL_NOT_ALLOWED', 'Tool execution aborted'));
          }
          toolEffect = Effect.raceFirst(
            toolEffect,
            Effect.async<never, AgentError>((resume) => {
              const onAbort = () =>
                resume(Effect.fail(new AgentError('TOOL_NOT_ALLOWED', 'Tool execution aborted')));
              batchCtx.signal!.addEventListener('abort', onAbort, { once: true });
              return Effect.sync(() => batchCtx.signal!.removeEventListener('abort', onAbort));
            })
          );
        }

        const rawResult = yield* toolEffect;
        const parts = normalizeToolReturn(rawResult);
        const textResult = typeof rawResult === 'string' ? rawResult : textOf(parts);
        const hasMedia = parts.some((p) => p.type === 'media');

        yield* hooks.emit(HOOK_POINT.TOOL_EXECUTE_AFTER, {
          toolName: call.name,
          args: parsedArgs,
          result: textResult,
          durationMs: Date.now() - start,
          sessionId: batchCtx.session.sessionId,
          turnId: batchCtx.session.currentTurnId,
          projectPath: batchCtx.session.cwd,
          callId: call.id,
        });
        return {
          output: textResult,
          ...(hasMedia ? { parts } : {}),
        };
      }).pipe(
        Effect.tapError((error) =>
          hooks.emit(HOOK_POINT.TOOL_EXECUTE_ERROR, {
            toolName: prepared.call.name,
            args: prepared.parsedArgs,
            error,
            sessionId: batchCtx.session.sessionId,
            turnId: batchCtx.session.currentTurnId,
            projectPath: batchCtx.session.cwd,
            callId: prepared.call.id,
          })
        )
      );
    }

    function executePreparedCall(
      prepared: PreparedToolCall,
      ctx: ToolBatchContext
    ): Effect.Effect<ToolResult> {
      const meta = {
        compactable: prepared.runner.compactable,
        includeInMemory: prepared.runner.includeInMemory,
      };
      return executePrepared(prepared, ctx).pipe(
        Effect.matchEffect({
          onSuccess: (result): Effect.Effect<ToolResult> =>
            Effect.succeed({
              status: 'ok',
              id: prepared.call.id,
              name: prepared.call.name,
              output: result.output,
              ...(result.parts ? { parts: result.parts } : {}),
              ...meta,
            }),
          onFailure: (error): Effect.Effect<ToolResult> => {
            if (error instanceof AgentError && error.code === 'TOOL_NOT_ALLOWED') {
              return Effect.succeed({
                status: 'denied',
                id: prepared.call.id,
                name: prepared.call.name,
                reason: error.message,
                ...meta,
              });
            }
            const code = error instanceof AgentError ? error.code : 'TOOL_EXECUTION_FAILED';
            const message = error instanceof AgentError ? error.message : String(error);
            return Effect.succeed({
              status: 'error',
              id: prepared.call.id,
              name: prepared.call.name,
              output: `[Error: ${code}] ${message}`,
              ...meta,
            });
          },
        }),
        Effect.catchAllDefect((defect) =>
          Effect.succeed({
            status: 'error' as const,
            id: prepared.call.id,
            name: prepared.call.name,
            output: `[Unexpected] ${String(defect)}`,
            ...meta,
          })
        )
      );
    }

    function splitWaves(toolCalls: readonly PreparedToolCall[]): PreparedToolCall[][] {
      const waves: PreparedToolCall[][] = [];
      let current: PreparedToolCall[] | undefined;
      for (const prepared of toolCalls) {
        if (prepared.runner.concurrencySafe) {
          if (!current) {
            current = [];
            waves.push(current);
          }
          current.push(prepared);
        } else {
          waves.push([prepared]);
          current = undefined;
        }
      }
      return waves;
    }

    function executeBatch(req: ExecuteToolBatchRequest): Effect.Effect<ToolResult[], AgentError> {
      const { toolCalls: preparedCalls, context: ctx } = req;
      return Effect.gen(function* () {
        const runTool = (prepared: PreparedToolCall): Effect.Effect<ToolResult> =>
          Effect.suspend(() =>
            ctx.signal?.aborted
              ? Effect.succeed({
                  status: 'denied',
                  id: prepared.call.id,
                  name: prepared.call.name,
                  reason: 'aborted',
                })
              : executePreparedCall(prepared, ctx)
          );

        const waveResults = yield* Effect.forEach(
          splitWaves(preparedCalls),
          (wave) => Effect.forEach(wave, runTool, { concurrency: 'unbounded' }),
          { concurrency: 1 }
        );

        const byId = new Map<string, ToolResult>();
        for (const wave of waveResults) for (const result of wave) byId.set(result.id, result);
        return preparedCalls.map((prepared) => byId.get(prepared.call.id)!);
      });
    }

    function prepare(
      mcpToolsOrOpts: McpToolSpec[] | PrepareToolsOptions = []
    ): Effect.Effect<ToolCatalog> {
      return Effect.sync(() => {
        const opts: PrepareToolsOptions = Array.isArray(mcpToolsOrOpts)
          ? { mcpTools: mcpToolsOrOpts }
          : mcpToolsOrOpts;
        const sessionKey = opts.sessionId ?? '';
        const activated = activatedSetFor(sessionKey);
        const catalog = createToolCatalog(registry.list(), opts.mcpTools ?? [], {
          allowedTools: opts.allowedTools,
          deferUnactivated: opts.deferUnactivated ?? false,
          activatedDeferred: activated,
        });
        catalogBySession.set(sessionKey, catalog);
        return catalog;
      });
    }

    function activateTools(sessionId: string, toolNames: readonly string[]): void {
      const set = activatedSetFor(sessionId);
      for (const name of toolNames) {
        if (name) set.add(name);
      }
    }

    function searchAndActivateDeferred(sessionId: string, query: string): ToolDescription[] {
      const catalog = catalogBySession.get(sessionId) ?? catalogBySession.get('');
      return catalog?.searchDeferred ? catalog.searchDeferred(query) : [];
    }

    return { prepare, activateTools, searchAndActivateDeferred, parseCall, prepareBatch, executeBatch };
  })
);

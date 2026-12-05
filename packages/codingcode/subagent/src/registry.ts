import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { randomUUID } from 'crypto';
import {
  BYPASS_PERMISSION_MODE,
  UNRESTRICTED_PERMISSION_MODE,
  AgentError,
  type PermissionMode,
} from '@codingcode/util';
import type { SandboxConfig, SandboxMode, SandboxPolicy } from '@codingcode/sandbox';
import {
  EventSinkService,
  isTurnEnd,
  type EndTransition,
  type FrameBody,
  type SubagentLifecycleStatus,
} from '@codingcode/sink';
import { MailboxService } from '@codingcode/mailbox';
import {
  SUBAGENT_RESULT_PREFIX,
  SessionService,
  childLineageOf,
  deriveChildLocator,
  transcriptPathOf,
  type SessionLocator,
  type SubagentResultEvent,
} from '@codingcode/session';
import { estimateTokensForContent } from '@codingcode/context';
import { textPart } from '@codingcode/model';
import { loadConfig } from '@codingcode/infra';
import { HOOK_POINT, HookService } from '@codingcode/hook';
import { TurnRegistryService } from '@codingcode/turn';
import { SubagentRunnerService } from './port.js';

export interface SubagentHandle {
  readonly sessionId: string;
  readonly agentName: string;
}

export interface SpawnSubagentRequest {
  readonly prompt: string;
  readonly agentName: string;
  readonly parent: SessionLocator;
  readonly parentPermissionMode?: PermissionMode;
  readonly parentPolicy?: SandboxPolicy;
  readonly model: string;
  readonly systemPrompt?: string;
  readonly resumeSessionId?: string;
  readonly description?: string;
}

export interface SubagentRunRegistryShape {
  spawn(req: SpawnSubagentRequest): Effect.Effect<SubagentHandle, AgentError>;
}

export class SubagentRunRegistryService extends Context.Tag('SubagentRunRegistry')<
  SubagentRunRegistryService,
  SubagentRunRegistryShape
>() {}

interface SubagentRun {
  readonly sessionId: string;
  readonly parent: SessionLocator;
  readonly agentName: string;
}

interface SubagentOutcome {
  readonly end: EndTransition;
  readonly content: string;
}

const BODY_TOKEN_BUDGET = 4000;

interface RenderedSubagentResult {
  readonly text: string;
  readonly pendingArchive?: { readonly path: string; readonly fullText: string };
}

function truncateToTokens(text: string, budget: number, reportPath?: string): RenderedSubagentResult {
  if (estimateTokensForContent(text) <= budget) return { text };
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokensForContent(text.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (reportPath) {
    return {
      text: `${text.slice(0, lo)}\n…[truncated; full report saved at ${reportPath}]`,
      pendingArchive: { path: reportPath, fullText: text },
    };
  }
  return { text: `${text.slice(0, lo)}\n…[truncated]` };
}

function renderResult(run: SubagentRun, outcome: SubagentOutcome): RenderedSubagentResult {
  const tail =
    outcome.end.reason === 'done'
      ? ''
      : outcome.end.reason === 'aborted'
        ? '\nThe subagent was interrupted. Resume it with resume_agent if the task is still needed.'
        : '\nThe subagent did not finish. Spawn it again if the task is still needed.';
  const body = `${outcome.content}${tail}`;
  const childLoc = deriveChildLocator(run.parent, run.sessionId);
  const reportPath = transcriptPathOf(childLoc).replace(/\.jsonl$/, '.final-report.md');
  const truncated = truncateToTokens(body, BODY_TOKEN_BUDGET, reportPath);
  return {
    text: [
      SUBAGENT_RESULT_PREFIX,
      `Task name: ${run.parent.sessionId}`,
      `Sender: ${run.sessionId}`,
      'Payload:',
      truncated.text,
    ].join('\n'),
    ...(truncated.pendingArchive ? { pendingArchive: truncated.pendingArchive } : {}),
  };
}

const failedEnd = (message: string): EndTransition => ({
  to: 'end',
  reason: 'error',
  error: { message, code: 'SUBAGENT_FAILED' },
});

const consume = (stream: AsyncGenerator<FrameBody>) =>
  Effect.tryPromise({
    try: async (): Promise<SubagentOutcome> => {
      let content = '';
      for await (const body of stream) {
        if (body.family === 'event') {
          if (body.event.type === 'text_delta') content += body.event.text;
          continue;
        }
        if (isTurnEnd(body)) {
          const end = body.transition;
          if (end.reason === 'done') {
            return { end, content: content || '(subagent completed without output)' };
          }
          if (end.reason === 'error') return { end, content: end.error.message };
          if (end.reason === 'maxSteps') {
            const message = 'subagent exhausted its step budget before finishing';
            return { end: failedEnd(message), content: message };
          }
          const message = content || 'subagent was aborted';
          return { end, content: message };
        }
      }
      const message = 'subagent stream ended without a terminal frame';
      return { end: failedEnd(message), content: message };
    },
    catch: (e) =>
      new AgentError('TOOL_EXECUTION_FAILED', e instanceof Error ? e.message : String(e)),
  });

function fallbackChildSandboxMode(parentPermissionMode: PermissionMode | undefined): SandboxMode {
  if (parentPermissionMode === UNRESTRICTED_PERMISSION_MODE) return 'unrestricted';
  if (parentPermissionMode === BYPASS_PERMISSION_MODE) return 'danger-full-access';
  return 'workspace-write';
}

function buildChildSandbox(
  parentPolicy: SandboxPolicy | undefined,
  parentPermissionMode: PermissionMode | undefined
): SandboxConfig {
  if (!parentPolicy) {
    return { mode: fallbackChildSandboxMode(parentPermissionMode) };
  }
  // 显式固定 mode 并剥离父会话一次性动态目录授权，避免子会话在 bypass 下误升至 danger-full-access
  return {
    mode: parentPolicy.mode,
    policy: {
      ...parentPolicy,
      additionalReadableRoots: [],
      additionalWritableRoots: [],
    },
  };
}

export const SubagentRunRegistryLayer = Layer.scoped(
  SubagentRunRegistryService,
  Effect.gen(function* () {
    const mailbox = yield* MailboxService;
    const runner = yield* SubagentRunnerService;
    const session = yield* SessionService;
    const sink = yield* EventSinkService;
    const hooks = yield* HookService;
    const turn = yield* TurnRegistryService;

    const parents = new Set<string>();

    const emitSubagent = (run: SubagentRun, status: SubagentLifecycleStatus) =>
      sink.emit(run.parent.sessionId, {
        family: 'event',
        event: {
          type: 'subagent_event',
          sessionId: run.sessionId,
          agentName: run.agentName,
          status,
        },
      });

    const drainRun = (run: SubagentRun, stream: AsyncGenerator<FrameBody>) =>
      Effect.gen(function* () {
        const settled = yield* Effect.either(consume(stream));
        const outcome: SubagentOutcome =
          settled._tag === 'Right'
            ? settled.right
            : { end: failedEnd(settled.left.message), content: settled.left.message };

        const rendered = renderResult(run, outcome);
        const event: SubagentResultEvent = {
          type: 'subagent_result',
          uuid: randomUUID(),
          sessionId: run.sessionId,
          agentName: run.agentName,
          content: rendered.text,
        };

        // 父会话已被删除时 appendEvent 失败，不再归档超长报告或向已清理的 mailbox 投递僵尸唤醒
        yield* session
          .appendEvent(run.parent, event)
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (!rendered.pendingArchive) return;
                try {
                  mkdirSync(dirname(rendered.pendingArchive.path), { recursive: true });
                  writeFileSync(
                    rendered.pendingArchive.path,
                    rendered.pendingArchive.fullText,
                    'utf8'
                  );
                } catch {
                  // ignore report write failure after transcript append succeeded
                }
              })
            ),
            Effect.andThen(
              mailbox.offer({ recipientSessionId: run.parent.sessionId, item: event })
            ),
            Effect.ignore
          );
        yield* turn.markDelivered(run.sessionId);

        const status: 'completed' | 'failed' =
          outcome.end.reason === 'done' ? 'completed' : 'failed';
        yield* emitSubagent(run, status);
        yield* hooks.emit(HOOK_POINT.AGENT_SUBAGENT_COMPLETE, {
          projectPath: run.parent.cwd,
          childSessionId: run.sessionId,
          agentName: run.agentName,
          status,
        });
      });

    const spawn = (req: SpawnSubagentRequest) =>
      Effect.gen(function* () {
        const { parent } = req;
        if (
          (yield* turn.runningChildren(parent.sessionId)) >= loadConfig().subagent.maxBackground
        ) {
          return yield* Effect.fail(
            new AgentError('TOOL_EXECUTION_FAILED', 'Concurrent subagent limit reached')
          );
        }

        const childPermissionMode: PermissionMode =
          req.parentPermissionMode === UNRESTRICTED_PERMISSION_MODE
            ? UNRESTRICTED_PERMISSION_MODE
            : BYPASS_PERMISSION_MODE;
        const sandbox = buildChildSandbox(req.parentPolicy, req.parentPermissionMode);

        const { stream, sessionId } = yield* runner.runSubagent([textPart(req.prompt)], {
          sessionId: req.resumeSessionId,
          cwd: parent.cwd,
          permissionMode: childPermissionMode,
          sandbox,
          lineage: childLineageOf(parent),
          subagent: {
            agentName: req.agentName,
            description: req.description,
            systemPrompt: req.systemPrompt,
          },
          model: req.model,
        });

        const run: SubagentRun = {
          sessionId,
          parent,
          agentName: req.agentName,
        };
        parents.add(parent.sessionId);
        yield* emitSubagent(run, 'spawned');

        yield* Effect.forkDaemon(drainRun(run, stream));
        return {
          sessionId,
          agentName: req.agentName,
        };
      });

    yield* Effect.addFinalizer(() =>
      Effect.forEach(parents, (parentSessionId) => turn.stopChildren(parentSessionId), {
        discard: true,
      }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            parents.clear();
          })
        )
      )
    );

    return { spawn };
  })
);

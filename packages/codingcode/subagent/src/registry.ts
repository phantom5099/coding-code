import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { Context, Effect, Layer } from 'effect';
import { randomUUID } from 'crypto';
import {
  ASK_BEFORE_EXEC_PERMISSION_MODE,
  AgentError,
  projectDataDir,
  type PermissionMode,
} from '@codingcode/util';
import type { SandboxConfig, SandboxPolicy } from '@codingcode/sandbox';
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

const execFileAsync = promisify(execFile);

export type SubagentRole = 'explorer' | 'worker' | 'reviewer';
export type SubagentIsolation = 'shared' | 'worktree';

export const READONLY_SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'tool_search',
  'read_file',
  'list_dir',
  'view_image',
  'search_code',
  'search_files',
  'execute_script',
  'todo_read',
  'workspace_diff',
  'use_skill',
  'memory_read',
  'list_mcp_resources',
  'read_mcp_resource',
]);

export interface SubagentHandle {
  readonly sessionId: string;
  readonly agentName: string;
  readonly worktreePath?: string;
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
  readonly role?: SubagentRole;
  readonly isolation?: SubagentIsolation;
}

export interface SubagentRunRegistryShape {
  spawn(req: SpawnSubagentRequest): Effect.Effect<SubagentHandle, AgentError>;
  resolveChildCwd?(sessionId: string): string | undefined;
}

export class SubagentRunRegistryService extends Context.Tag('SubagentRunRegistry')<
  SubagentRunRegistryService,
  SubagentRunRegistryShape
>() {}

interface WorktreeInfo {
  readonly repoCwd: string;
  readonly worktreePath: string;
  readonly baseHead: string;
}

interface SubagentRun {
  readonly sessionId: string;
  readonly parent: SessionLocator;
  readonly childCwd: string;
  readonly agentName: string;
  readonly worktree?: WorktreeInfo;
}

interface SubagentOutcome {
  readonly end: EndTransition;
  readonly content: string;
}

const BODY_TOKEN_BUDGET = 4000;

function truncateToTokens(text: string, budget: number, reportPath?: string): string {
  if (estimateTokensForContent(text) <= budget) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokensForContent(text.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (reportPath) {
    try {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, text, 'utf8');
      return `${text.slice(0, lo)}\n…[truncated; full report saved at ${reportPath}]`;
    } catch {
      // fall through
    }
  }
  return `${text.slice(0, lo)}\n…[truncated]`;
}

async function createDetachedWorktree(repoCwd: string): Promise<WorktreeInfo> {
  const headRes = await execFileAsync('git', ['rev-parse', 'HEAD'], {
    cwd: repoCwd,
    windowsHide: true,
  });
  const baseHead = headRes.stdout.trim();
  const wtDir = join(projectDataDir(repoCwd), 'worktrees', `wt-${randomUUID().slice(0, 8)}`);
  mkdirSync(dirname(wtDir), { recursive: true });
  await execFileAsync('git', ['worktree', 'add', '--detach', wtDir, 'HEAD'], {
    cwd: repoCwd,
    windowsHide: true,
  });
  return { repoCwd, worktreePath: wtDir, baseHead };
}

async function settleDetachedWorktree(wt: WorktreeInfo): Promise<{ preserved: boolean }> {
  try {
    const statusRes = await execFileAsync('git', ['status', '--porcelain'], {
      cwd: wt.worktreePath,
      windowsHide: true,
    });
    const headRes = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: wt.worktreePath,
      windowsHide: true,
    });
    const hasChanges =
      statusRes.stdout.trim().length > 0 || headRes.stdout.trim() !== wt.baseHead;
    if (hasChanges) {
      return { preserved: true };
    }
    await execFileAsync('git', ['worktree', 'remove', '--force', wt.worktreePath], {
      cwd: wt.repoCwd,
      windowsHide: true,
    });
    return { preserved: false };
  } catch {
    try {
      rmSync(wt.worktreePath, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return { preserved: false };
  }
}

function renderResult(run: SubagentRun, outcome: SubagentOutcome, worktreeNote = ''): string {
  const tail =
    outcome.end.reason === 'done'
      ? ''
      : outcome.end.reason === 'aborted'
        ? '\nThe subagent was interrupted. Resume it with resume_agent if the task is still needed.'
        : '\nThe subagent did not finish. Spawn it again if the task is still needed.';
  const body = `${outcome.content}${worktreeNote}${tail}`;
  const childLoc = deriveChildLocator({ ...run.parent, cwd: run.childCwd }, run.sessionId);
  const reportPath = transcriptPathOf(childLoc).replace(/\.jsonl$/, '.final-report.md');
  return [
    SUBAGENT_RESULT_PREFIX,
    `Task name: ${run.parent.sessionId}`,
    `Sender: ${run.sessionId}`,
    'Payload:',
    truncateToTokens(body, BODY_TOKEN_BUDGET, reportPath),
  ].join('\n');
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

function buildChildSandbox(
  role: SubagentRole | undefined,
  parentPolicy: SandboxPolicy | undefined,
  effectiveCwd: string
): SandboxConfig | undefined {
  const isReadOnlyRole = role === 'explorer' || role === 'reviewer';
  if (isReadOnlyRole) {
    return {
      mode: 'read-only',
      ...(parentPolicy
        ? {
            policy: {
              ...parentPolicy,
              mode: 'read-only',
              workspaceRoot: effectiveCwd,
              additionalWritableRoots: [],
              network: { mode: 'none', hosts: [], ports: [] },
            },
          }
        : {}),
    };
  }
  if (!parentPolicy) return undefined;
  if (effectiveCwd !== parentPolicy.workspaceRoot) {
    return {
      policy: {
        ...parentPolicy,
        workspaceRoot: effectiveCwd,
      },
    };
  }
  return { policy: parentPolicy };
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
    const childCwds = new Map<string, string>();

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

        let worktreeNote = '';
        if (run.worktree) {
          const wtStatus = yield* Effect.promise(() => settleDetachedWorktree(run.worktree!));
          if (wtStatus.preserved) {
            worktreeNote = `\nIsolated worktree preserved with changes: ${run.worktree.worktreePath}`;
          } else {
            childCwds.delete(run.sessionId);
          }
        }

        const event: SubagentResultEvent = {
          type: 'subagent_result',
          uuid: randomUUID(),
          sessionId: run.sessionId,
          agentName: run.agentName,
          content: renderResult(run, outcome, worktreeNote),
        };

        yield* session.appendEvent(run.parent, event).pipe(Effect.ignore);
        yield* mailbox
          .offer({ recipientSessionId: run.parent.sessionId, item: event })
          .pipe(Effect.ignore);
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

        let worktree: WorktreeInfo | undefined;
        let effectiveCwd =
          (req.resumeSessionId ? childCwds.get(req.resumeSessionId) : undefined) ?? parent.cwd;

        if (req.isolation === 'worktree' && !req.resumeSessionId && req.role !== 'explorer' && req.role !== 'reviewer') {
          worktree = yield* Effect.tryPromise({
            try: () => createDetachedWorktree(parent.cwd),
            catch: (e) =>
              new AgentError(
                'TOOL_EXECUTION_FAILED',
                `Failed to create isolated git worktree: ${e instanceof Error ? e.message : String(e)}`
              ),
          });
          effectiveCwd = worktree.worktreePath;
        }

        const isReadOnlyRole = req.role === 'explorer' || req.role === 'reviewer';
        const sandbox = buildChildSandbox(req.role, req.parentPolicy, effectiveCwd);

        const { stream, sessionId } = yield* runner.runSubagent([textPart(req.prompt)], {
          sessionId: req.resumeSessionId,
          cwd: effectiveCwd,
          permissionMode: req.parentPermissionMode ?? ASK_BEFORE_EXEC_PERMISSION_MODE,
          sandbox,
          ...(isReadOnlyRole ? { allowedTools: READONLY_SUBAGENT_TOOLS } : {}),
          lineage: childLineageOf(parent),
          subagent: {
            agentName: req.agentName,
            description: req.description,
            systemPrompt: req.systemPrompt,
          },
          model: req.model,
        });

        if (effectiveCwd !== parent.cwd) {
          childCwds.set(sessionId, effectiveCwd);
        }

        const run: SubagentRun = {
          sessionId,
          parent,
          childCwd: effectiveCwd,
          agentName: req.agentName,
          ...(worktree ? { worktree } : {}),
        };
        parents.add(parent.sessionId);
        yield* emitSubagent(run, 'spawned');

        yield* Effect.forkDaemon(drainRun(run, stream));
        return {
          sessionId,
          agentName: req.agentName,
          ...(worktree ? { worktreePath: worktree.worktreePath } : {}),
        };
      });

    yield* Effect.addFinalizer(() =>
      Effect.forEach(parents, (parentSessionId) => turn.stopChildren(parentSessionId), {
        discard: true,
      }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            parents.clear();
            childCwds.clear();
          })
        )
      )
    );

    return {
      spawn,
      resolveChildCwd: (sessionId: string) => childCwds.get(sessionId),
    };
  })
);

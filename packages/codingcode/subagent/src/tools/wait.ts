import { z } from 'zod';
import { Effect } from 'effect';
import type { Context } from 'effect';
import { defineTool } from '@codingcode/tool';
import { AgentError } from '@codingcode/util';
import type { TurnRegistryService, WaitOutcome } from '@codingcode/turn';

export const SUBAGENT_WAIT_MIN_MS = 10_000;
export const SUBAGENT_WAIT_DEFAULT_MS = 30_000;
export const SUBAGENT_WAIT_MAX_MS = 3_600_000;

const waitParams = z.object({
  session_ids: z
    .array(z.string().min(1))
    .min(1)
    .max(16)
    .describe('One or more subagent session IDs returned by spawn_agent or spawn_agents_batch'),
  return_when: z
    .enum(['all', 'any'])
    .optional()
    .describe('Return when "all" listed subagents finish (default) or as soon as "any" finishes'),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('upper bound for this wait, clamped to [10000, 3600000]; default 30000'),
});

export const createWaitAgentTool = (turn: Context.Tag.Service<typeof TurnRegistryService>) =>
  defineTool({
  name: 'wait_agent',
  concurrencySafe: true,
  description:
    'Wait until all or any of the given subagent session_ids reach a terminal state (or yield early if the user sends a steer message). Final outputs are delivered to this conversation automatically.',
  parameters: waitParams,
  execute: ({ session_ids, return_when = 'all', timeoutMs }, ctx) =>
    Effect.gen(function* () {
      const clamped = Math.min(
        Math.max(timeoutMs ?? SUBAGENT_WAIT_DEFAULT_MS, SUBAGENT_WAIT_MIN_MS),
        SUBAGENT_WAIT_MAX_MS
      );

      for (const id of session_ids) {
        const probe = yield* turn.wait(id, 0);
        if (probe === undefined) {
          return yield* Effect.fail(
            new AgentError('TOOL_EXECUTION_FAILED', `Unknown subagent: ${id}`)
          );
        }
      }

      const steerRace = ctx?.session?.sessionId
        ? turn.waitForSteer(ctx.session.sessionId).pipe(Effect.as<'steered'>('steered'))
        : Effect.never;

      if (session_ids.length === 1) {
        const singleId = session_ids[0]!;
        const singleRes = yield* Effect.race(
          turn.wait(singleId, clamped).pipe(
            Effect.map((r): WaitOutcome | 'steered' | undefined => r)
          ),
          steerRace
        );
        if (singleRes === undefined) {
          return yield* Effect.fail(
            new AgentError('TOOL_EXECUTION_FAILED', `Unknown subagent: ${singleId}`)
          );
        }
        return singleRes;
      }

      const waitTarget =
        return_when === 'any'
          ? Effect.raceAll(session_ids.map((id) => turn.wait(id, clamped))).pipe(
              Effect.as<'done'>('done')
            )
          : Effect.all(
              session_ids.map((id) => turn.wait(id, clamped)),
              { concurrency: 'unbounded' }
            ).pipe(Effect.as<'done'>('done'));

      const wakeReason = yield* Effect.race(waitTarget, steerRace);
      const statuses: string[] = [];
      for (const id of session_ids) {
        const snap = yield* turn.wait(id, 0);
        statuses.push(`- ${id}: ${snap === 'timeout' ? 'running' : (snap ?? 'unknown')}`);
      }
      const header =
        wakeReason === 'steered'
          ? 'Yielded early due to user steer input:'
          : `Wait (${return_when}) finished:`;
      return `${header}\n${statuses.join('\n')}`;
    }),
});

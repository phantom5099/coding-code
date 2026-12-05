import { z } from 'zod';
import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import { loadConfig } from '@codingcode/infra';
import { defineTool } from '@codingcode/tool';
import { HOOK_POINT, HookService } from '@codingcode/hook';
import { TurnRegistryService } from '@codingcode/turn';
import { SubagentRunRegistryService } from '../registry.js';

function interpolatePrompt(template: string, item: Record<string, unknown>, index: number): string {
  const withFields = template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    if (key === 'item') return JSON.stringify(item);
    if (key === 'index') return String(index);
    const val = item[key];
    if (val === undefined || val === null) return '';
    return typeof val === 'string' ? val : JSON.stringify(val);
  });
  return withFields === template ? `${template}\n\nItem #${index + 1}: ${JSON.stringify(item)}` : withFields;
}

const batchParams = z.object({
  items: z
    .array(z.record(z.string(), z.unknown()))
    .min(1)
    .max(16)
    .describe('Structured records to fan out across subagents'),
  prompt_template: z
    .string()
    .min(1)
    .describe('Prompt template using {{field}} placeholders (or {{item}} for JSON)'),
  role: z
    .enum(['explorer', 'worker', 'reviewer'])
    .optional()
    .describe('Role applied to every spawned subagent (default "explorer")'),
  max_concurrency: z
    .number()
    .int()
    .min(1)
    .max(8)
    .optional()
    .describe('Maximum subagents to launch concurrently, bounded by subagent.maxBackground'),
});

export const spawnAgentsBatchTool = defineTool<
  HookService | SubagentRunRegistryService | TurnRegistryService,
  typeof batchParams
>({
  name: 'spawn_agents_batch',
  concurrencySafe: true,
  approval: { action: 'subagent', requiresConfirmation: true },
  description:
    'Fan out homogeneous tasks across multiple subagents from an array of items and a prompt_template, returning all spawned session_ids for wait_agent.',
  parameters: batchParams,
  execute: ({ items, prompt_template, role = 'explorer', max_concurrency = 4 }, ctx) =>
    Effect.gen(function* () {
      const hooks = yield* HookService;
      const subagents = yield* SubagentRunRegistryService;
      const turn = yield* TurnRegistryService;
      const parent = ctx?.session;
      if (!ctx || !parent?.cwd || !ctx.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_POLICY_DENIED', 'spawn_agents_batch requires a sandbox policy')
        );
      }
      if (!parent.sessionId) {
        return yield* Effect.fail(
          new AgentError('CONFIG_MISSING', 'spawn_agents_batch requires the parent session id')
        );
      }

      const maxBg = loadConfig().subagent.maxBackground;
      const running = yield* turn.runningChildren(parent.sessionId);
      const availableSlots = Math.max(0, Math.min(max_concurrency, maxBg - running));
      if (availableSlots === 0) {
        return yield* Effect.fail(
          new AgentError('TOOL_EXECUTION_FAILED', 'Concurrent subagent limit reached')
        );
      }

      const toLaunch = items.slice(0, availableSlots);
      const launched: Array<{ index: number; agentName: string; sessionId: string }> = [];

      for (let idx = 0; idx < toLaunch.length; idx++) {
        const item = toLaunch[idx]!;
        const agentName = `${role}-${idx + 1}`;
        const prompt = interpolatePrompt(prompt_template, item, idx);
        const decision = yield* hooks.emitDecision(HOOK_POINT.AGENT_SUBAGENT_SPAWN_BEFORE, {
          agentName,
          prompt,
          parentSessionId: parent.sessionId,
          projectPath: parent.cwd,
        });
        if (decision && decision.decision === 'deny') {
          return yield* Effect.fail(
            new AgentError(
              'TOOL_NOT_ALLOWED',
              `Subagent spawn denied: ${decision.reason ?? 'no reason'}`
            )
          );
        }

        const handle = yield* subagents.spawn({
          prompt,
          agentName,
          description: `batch item ${idx + 1}/${items.length}`,
          model: ctx.model,
          role,
          parent,
          parentPermissionMode: ctx.permissionMode ?? 'askBeforeExec',
          parentPolicy: ctx.sandboxPolicy,
        });

        yield* hooks.emit(HOOK_POINT.AGENT_SUBAGENT_SPAWN_AFTER, {
          childSessionId: handle.sessionId,
          agentName: handle.agentName,
          projectPath: parent.cwd,
        });

        launched.push({ index: idx, agentName: handle.agentName, sessionId: handle.sessionId });
      }

      const skipped = items.length - launched.length;
      const lines = [
        `Spawned ${launched.length} subagent(s):`,
        ...launched.map((h) => `- [${h.index}] ${h.agentName} (${h.sessionId})`),
      ];
      if (skipped > 0) {
        lines.push(
          `(${skipped} remaining item(s) deferred due to concurrent quota ${maxBg}; spawn them after active subagents finish)`
        );
      }
      return lines.join('\n');
    }),
});

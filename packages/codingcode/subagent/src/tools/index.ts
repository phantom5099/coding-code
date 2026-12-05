import { Effect } from 'effect';
import type { Context } from 'effect';
import { HookService } from '@codingcode/hook';
import { MailboxService } from '@codingcode/mailbox';
import { SessionService } from '@codingcode/session';
import type { ToolDefinition } from '@codingcode/tool';
import { TurnRegistryService } from '@codingcode/turn';
import { SubagentRunRegistryService, type SubagentRunRegistryShape } from '../registry.js';
import { createSpawnAgentTool, type SpawnAgentDeps } from './spawn.js';
import { createSpawnAgentsBatchTool, type SpawnAgentsBatchDeps } from './batch.js';
import {
  createWaitAgentTool,
  SUBAGENT_WAIT_MIN_MS,
  SUBAGENT_WAIT_DEFAULT_MS,
  SUBAGENT_WAIT_MAX_MS,
} from './wait.js';
import { createResumeAgentTool, type ResumeAgentDeps } from './resume.js';
import { createSendMessageTool, type SendMessageDeps } from './message.js';
import { createInterruptAgentTool } from './interrupt.js';
import { createListAgentsTool } from './list.js';

export {
  createSpawnAgentTool,
  type SpawnAgentDeps,
  createSpawnAgentsBatchTool,
  type SpawnAgentsBatchDeps,
  createWaitAgentTool,
  SUBAGENT_WAIT_MIN_MS,
  SUBAGENT_WAIT_DEFAULT_MS,
  SUBAGENT_WAIT_MAX_MS,
  createResumeAgentTool,
  type ResumeAgentDeps,
  createSendMessageTool,
  type SendMessageDeps,
  createInterruptAgentTool,
  createListAgentsTool,
};

export interface SubagentToolsDeps {
  readonly hooks: Context.Tag.Service<typeof HookService>;
  readonly subagents: SubagentRunRegistryShape;
  readonly turn: Context.Tag.Service<typeof TurnRegistryService>;
  readonly mailbox: Context.Tag.Service<typeof MailboxService>;
  readonly session: Context.Tag.Service<typeof SessionService>;
}

export const createSubagentTools = (deps: SubagentToolsDeps): readonly ToolDefinition<any>[] => [
  createSpawnAgentTool(deps),
  createSpawnAgentsBatchTool(deps),
  createWaitAgentTool(deps.turn),
  createResumeAgentTool(deps),
  createSendMessageTool(deps),
  createInterruptAgentTool(deps.turn),
  createListAgentsTool(deps.turn),
];

export const makeSubagentTools: Effect.Effect<
  readonly ToolDefinition<any>[],
  never,
  HookService | SubagentRunRegistryService | TurnRegistryService | MailboxService | SessionService
> = Effect.gen(function* () {
  const hooks = yield* HookService;
  const subagents = yield* SubagentRunRegistryService;
  const turn = yield* TurnRegistryService;
  const mailbox = yield* MailboxService;
  const session = yield* SessionService;
  return createSubagentTools({ hooks, subagents, turn, mailbox, session });
});

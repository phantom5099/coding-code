import { Effect } from 'effect';
import { EventSinkService } from '@codingcode/sink';
import type { ToolDefinition } from '@codingcode/tool';
import { AskWaitService } from '../port.js';
import { createAskUserTool, type AskUserDeps } from './ask-user.js';

export { createAskUserTool, type AskUserDeps };

export const createAskUserTools = (deps: AskUserDeps): readonly ToolDefinition<any>[] => [
  createAskUserTool(deps),
];

export const makeAskUserTools: Effect.Effect<
  readonly ToolDefinition<any>[],
  never,
  AskWaitService | EventSinkService
> = Effect.gen(function* () {
  const wait = yield* AskWaitService;
  const sink = yield* EventSinkService;
  return createAskUserTools({ wait, sink });
});

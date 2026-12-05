import { Effect } from 'effect';
import type { Context } from 'effect';
import { JobRegistryService } from '@codingcode/jobs';
import type { ToolDefinition } from '@codingcode/tool';
import { createBashTool } from './exec.js';

export { createBashTool };

export const createBashTools = (
  jobRegistry?: Context.Tag.Service<typeof JobRegistryService>
): readonly ToolDefinition<any>[] => [createBashTool(jobRegistry)];

export const makeBashTools: Effect.Effect<
  readonly ToolDefinition<any>[],
  never,
  JobRegistryService
> = Effect.gen(function* () {
  const jobRegistry = yield* JobRegistryService;
  return createBashTools(jobRegistry);
});

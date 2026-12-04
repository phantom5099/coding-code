import { z } from 'zod';
import { Effect, Option } from 'effect';
import { AgentError } from '@codingcode/util';
import { EventSinkService } from '@codingcode/sink';
import { defineTool } from '@codingcode/tool';
import { TodoService, formatTodoPlan, TODO_MAX_ITEMS, TODO_MAX_STEP_LEN } from '../port.js';

const todoSchema = z.object({
  plan: z
    .array(
      z.object({
        step: z.string().min(1).max(TODO_MAX_STEP_LEN),
        status: z.enum(['pending', 'in_progress', 'completed']),
      })
    )
    .max(TODO_MAX_ITEMS),
});

export const todoWriteTool = defineTool<TodoService, typeof todoSchema>({
  name: 'todo_write',
  concurrencySafe: true,
  compactable: true,
  description:
    'Replace the current task list. Use for multi-step work to track plan and progress. Pass the full updated plan; previous list is replaced entirely. Returns the full current list after writing — treat it as ground truth for your next update.',
  parameters: todoSchema,
  execute: ({ plan }, ctx) =>
    Effect.gen(function* () {
      const todoSvc = yield* TodoService;
      const sinkOpt = yield* Effect.serviceOption(EventSinkService);
      const sessionId = ctx?.session?.sessionId;
      if (!sessionId)
        return yield* Effect.fail(
          new AgentError('TOOL_EXECUTION_FAILED', 'todo_write requires sessionId')
        );
      todoSvc.write(sessionId, plan, ctx?.session?.cwd);
      if (Option.isSome(sinkOpt)) {
        yield* sinkOpt.value.emit(sessionId, {
          family: 'event',
          event: { type: 'todo_event', todos: plan },
        });
      }
      return formatTodoPlan(plan);
    }),
});

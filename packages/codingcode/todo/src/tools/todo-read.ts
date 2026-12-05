import { z } from 'zod';
import { Effect } from 'effect';
import type { Context } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool } from '@codingcode/tool';
import { type TodoService, formatTodoPlan } from '../port.js';

const emptySchema = z.object({});

export const createTodoReadTool = (todo: Context.Tag.Service<typeof TodoService>) =>
  defineTool({
    name: 'todo_read',
    concurrencySafe: true,
    compactable: true,
    description:
      'Read the current task list. Use it before updating the plan whenever you are unsure of the list contents — e.g. after older tool results have been compacted away — so completed items are never dropped. Returns the full current list, or tells you the list is empty.',
    parameters: emptySchema,
    execute: (_args, ctx) =>
      Effect.gen(function* () {
        const sessionId = ctx?.session?.sessionId;
        if (!sessionId)
          return yield* Effect.fail(
            new AgentError('TOOL_EXECUTION_FAILED', 'todo_read requires sessionId')
          );
        const plan = todo.read(sessionId, ctx?.session?.cwd);
        return plan.length === 0 ? 'Todo list is empty.' : formatTodoPlan(plan);
      }),
  });

import { Effect } from 'effect';
import { EventSinkService } from '@codingcode/sink';
import type { ToolDefinition } from '@codingcode/tool';
import { TodoService } from '../port.js';
import { createTodoWriteTool, type TodoWriteDeps } from './todo-write.js';
import { createTodoReadTool } from './todo-read.js';

export { createTodoWriteTool, createTodoReadTool, type TodoWriteDeps };

export const createTodoTools = (deps: TodoWriteDeps): readonly ToolDefinition<any>[] => [
  createTodoWriteTool(deps),
  createTodoReadTool(deps.todo),
];

export const makeTodoTools: Effect.Effect<
  readonly ToolDefinition<any>[],
  never,
  TodoService | EventSinkService
> = Effect.gen(function* () {
  const todo = yield* TodoService;
  const sink = yield* EventSinkService;
  return createTodoTools({ todo, sink });
});

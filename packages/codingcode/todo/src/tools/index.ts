import type { ToolDefinition } from '@codingcode/tool';
import { todoWriteTool } from './todo-write.js';
import { todoReadTool } from './todo-read.js';

export { todoWriteTool, todoReadTool };

export const TODO_TOOLS: readonly ToolDefinition<any, any>[] = [todoWriteTool, todoReadTool];

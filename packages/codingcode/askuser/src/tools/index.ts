import type { ToolDefinition } from '@codingcode/tool';
import { askUserTool } from './ask-user.js';

export { askUserTool };

export const ASKUSER_TOOLS: readonly ToolDefinition<any, any>[] = [askUserTool];

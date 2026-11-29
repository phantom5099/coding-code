import type { ToolDefinition } from '@codingcode/tool';
import { FS_TOOLS } from '@codingcode/fs';
import { BASH_TOOLS } from '@codingcode/bash';
import { WEB_TOOLS } from '@codingcode/web';
import { TODO_TOOLS } from '@codingcode/todo';
import { ASKUSER_TOOLS } from '@codingcode/askuser';
import { SUBAGENT_TOOLS } from '@codingcode/subagent';

export const ALL_BUILTIN_TOOLS: readonly ToolDefinition<any, any>[] = [
  ...FS_TOOLS,
  ...BASH_TOOLS,
  ...WEB_TOOLS,
  ...TODO_TOOLS,
  ...ASKUSER_TOOLS,
  ...SUBAGENT_TOOLS,
];

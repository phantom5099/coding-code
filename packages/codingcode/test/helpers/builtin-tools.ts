import { CORE_META_TOOLS, type ToolDefinition } from '@codingcode/tool';
import { FS_TOOLS } from '@codingcode/fs';
import { BASH_TOOLS } from '@codingcode/bash';
import { JOBS_TOOLS } from '@codingcode/jobs';
import { WEB_TOOLS } from '@codingcode/web';
import { BROWSER_TOOLS } from '@codingcode/browser';
import { PTC_TOOLS } from '@codingcode/ptc';
import { TODO_TOOLS } from '@codingcode/todo';
import { ASKUSER_TOOLS } from '@codingcode/askuser';
import { SUBAGENT_TOOLS } from '@codingcode/subagent';
import { SKILL_TOOLS } from '@codingcode/skill';
import { MEMORY_TOOLS } from '@codingcode/memory';
import { CHECKPOINT_TOOLS } from '@codingcode/checkpoint';

export const ALL_BUILTIN_TOOLS: readonly ToolDefinition<any, any>[] = [
  ...CORE_META_TOOLS,
  ...FS_TOOLS,
  ...BASH_TOOLS,
  ...JOBS_TOOLS,
  ...WEB_TOOLS,
  ...BROWSER_TOOLS,
  ...PTC_TOOLS,
  ...TODO_TOOLS,
  ...ASKUSER_TOOLS,
  ...SUBAGENT_TOOLS,
  ...SKILL_TOOLS,
  ...MEMORY_TOOLS,
  ...CHECKPOINT_TOOLS,
];

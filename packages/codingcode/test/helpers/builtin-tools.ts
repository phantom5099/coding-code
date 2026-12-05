import { createCoreMetaTools, type CoreMetaToolsDeps, type ToolDefinition } from '@codingcode/tool';
import { createFsTools, type FileObservationShape } from '@codingcode/fs';
import { createBashTools } from '@codingcode/bash';
import { createJobsTools } from '@codingcode/jobs';
import { WEB_TOOLS } from '@codingcode/web';
import { createBrowserTools } from '@codingcode/browser';
import { PTC_TOOLS } from '@codingcode/ptc';
import { createTodoTools, type TodoWriteDeps } from '@codingcode/todo';
import { createAskUserTools, type AskUserDeps } from '@codingcode/askuser';
import { createSubagentTools, type SubagentToolsDeps } from '@codingcode/subagent';
import { createSkillTools } from '@codingcode/skill';
import { MEMORY_TOOLS } from '@codingcode/memory';
import { createCheckpointTools } from '@codingcode/checkpoint';

function unimplementedStub<T extends object>(label: string): T {
  return new Proxy({} as T, {
    get(_target, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      throw new Error(`Unbound test stub "${label}.${String(prop)}" invoked`);
    },
  });
}

export interface StubBuiltinToolsOverrides {
  readonly mcp?: CoreMetaToolsDeps['mcp'];
  readonly executor?: CoreMetaToolsDeps['executor'];
  readonly obs?: FileObservationShape;
  readonly jobs?: Parameters<typeof createJobsTools>[0];
  readonly browser?: Parameters<typeof createBrowserTools>[0];
  readonly todo?: TodoWriteDeps['todo'];
  readonly sink?: TodoWriteDeps['sink'];
  readonly askWait?: AskUserDeps['wait'];
  readonly hooks?: SubagentToolsDeps['hooks'];
  readonly subagents?: SubagentToolsDeps['subagents'];
  readonly turn?: SubagentToolsDeps['turn'];
  readonly mailbox?: SubagentToolsDeps['mailbox'];
  readonly session?: SubagentToolsDeps['session'];
  readonly skills?: Parameters<typeof createSkillTools>[0];
  readonly checkpoint?: Parameters<typeof createCheckpointTools>[0];
}

export function createStubBuiltinTools(
  overrides: StubBuiltinToolsOverrides = {}
): readonly ToolDefinition<any>[] {
  const sink: AskUserDeps['sink'] =
    overrides.sink ?? unimplementedStub<AskUserDeps['sink']>('EventSinkService');
  return [
    ...createCoreMetaTools({
      mcp: overrides.mcp ?? unimplementedStub('McpService'),
      executor: overrides.executor ?? {
        activateTools: () => {},
        searchAndActivateDeferred: () => [],
      },
    }),
    ...createFsTools(overrides.obs),
    ...createBashTools(overrides.jobs),
    ...createJobsTools(overrides.jobs ?? unimplementedStub('JobRegistryService')),
    ...WEB_TOOLS,
    ...createBrowserTools(overrides.browser ?? unimplementedStub('BrowserSessionService')),
    ...PTC_TOOLS,
    ...createTodoTools({
      todo: overrides.todo ?? unimplementedStub('TodoService'),
      ...(overrides.sink ? { sink: overrides.sink } : {}),
    }),
    ...createAskUserTools({
      wait: overrides.askWait ?? unimplementedStub('AskWaitService'),
      sink,
    }),
    ...createSubagentTools({
      hooks: overrides.hooks ?? unimplementedStub('HookService'),
      subagents: overrides.subagents ?? unimplementedStub('SubagentRunRegistryService'),
      turn: overrides.turn ?? unimplementedStub('TurnRegistryService'),
      mailbox: overrides.mailbox ?? unimplementedStub('MailboxService'),
      session: overrides.session ?? unimplementedStub('SessionService'),
    }),
    ...createSkillTools(overrides.skills ?? unimplementedStub('SkillService')),
    ...MEMORY_TOOLS,
    ...createCheckpointTools(overrides.checkpoint ?? unimplementedStub('CheckpointService')),
  ];
}

export const ALL_BUILTIN_TOOLS: readonly ToolDefinition<any>[] = createStubBuiltinTools();

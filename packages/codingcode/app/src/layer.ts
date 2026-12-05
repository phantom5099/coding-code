import { Layer, ManagedRuntime } from 'effect';
import { HookLayer } from '@codingcode/hook';
import { RulesLayer } from '@codingcode/rules';
import { SKILL_TOOLS, SkillLayer } from '@codingcode/skill';
import { LlmLayer } from '@codingcode/model';
import { McpLayer } from '@codingcode/mcp';
import { CHECKPOINT_TOOLS, CheckpointLayer } from '@codingcode/checkpoint';
import { ApprovalLayer, ApprovalWaitLayer } from '@codingcode/approval';
import { EventSinkLayer } from '@codingcode/sink';
import { TODO_TOOLS, TodoLayer } from '@codingcode/todo';
import { ASKUSER_TOOLS, AskWaitLayer } from '@codingcode/askuser';
import { SessionLayer } from '@codingcode/session';
import { CORE_META_TOOLS, ToolExecutorLayer, makeToolRegistryLayer } from '@codingcode/tool';
import { FS_TOOLS, FileObservationLayer } from '@codingcode/fs';
import { BASH_TOOLS } from '@codingcode/bash';
import { JOBS_TOOLS, JobRegistryLayer } from '@codingcode/jobs';
import { WEB_TOOLS } from '@codingcode/web';
import { BROWSER_TOOLS, BrowserSessionLayer } from '@codingcode/browser';
import { PTC_TOOLS } from '@codingcode/ptc';
import { ContextLayer } from '@codingcode/context';
import { MEMORY_TOOLS, MemoryLayer } from '@codingcode/memory';
import { AgentLayer, ToolEnvLayer } from '@codingcode/agent';
import {
  SUBAGENT_TOOLS,
  SubagentRunnerLayer,
  SubagentRunRegistryLayer,
} from '@codingcode/subagent';
import { TurnRegistryLayer } from '@codingcode/turn';
import { MailboxLayer } from '@codingcode/mailbox';
import { SchedulerLayer } from '@codingcode/scheduler';
import { TranscriptionLayer } from '@codingcode/transcription';

const InfraLayer = Layer.mergeAll(
  HookLayer,
  RulesLayer,
  SkillLayer,
  McpLayer,
  EventSinkLayer,
  MailboxLayer,
  ApprovalWaitLayer,
  AskWaitLayer,
  TodoLayer,
  FileObservationLayer,
  BrowserSessionLayer
);

const TurnWithDeps = TurnRegistryLayer.pipe(Layer.provide(EventSinkLayer));

const JobRegistryWithDeps = JobRegistryLayer.pipe(
  Layer.provide(Layer.mergeAll(SessionLayer, MailboxLayer, TurnWithDeps))
);

const ApprovalWithDeps = ApprovalLayer.pipe(
  Layer.provide(Layer.mergeAll(HookLayer, EventSinkLayer, ApprovalWaitLayer))
);

const ToolRegistryWithTools = makeToolRegistryLayer([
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
]);

const ToolExecutorWithDeps = ToolExecutorLayer.pipe(
  Layer.provide(Layer.mergeAll(HookLayer, ToolRegistryWithTools))
);
const ContextWithDeps = ContextLayer.pipe(
  Layer.provide(Layer.mergeAll(SessionLayer, LlmLayer, EventSinkLayer, TurnWithDeps))
);
const MemoryWithDeps = MemoryLayer.pipe(Layer.provide(LlmLayer));

const AgentServiceLayers = Layer.mergeAll(
  InfraLayer,
  SessionLayer,
  ToolExecutorWithDeps,
  ApprovalWithDeps,
  ContextWithDeps,
  MemoryWithDeps,
  CheckpointLayer,
  LlmLayer,
  TurnWithDeps,
  JobRegistryWithDeps
);

const AgentWithDeps = AgentLayer.pipe(
  Layer.provide(Layer.mergeAll(AgentServiceLayers, ToolEnvLayer))
);

const SubagentWithDeps = SubagentRunnerLayer.pipe(Layer.provide(AgentWithDeps));

const SubagentRunRegistryWithDeps = SubagentRunRegistryLayer.pipe(
  Layer.provide(
    Layer.mergeAll(
      SubagentWithDeps,
      SessionLayer,
      MailboxLayer,
      EventSinkLayer,
      HookLayer,
      TurnWithDeps
    )
  )
);

export const AppLayer = Layer.mergeAll(
  InfraLayer,
  LlmLayer,
  ApprovalWithDeps,
  SessionLayer,
  ToolRegistryWithTools,
  ToolExecutorWithDeps,
  ContextWithDeps,
  MemoryWithDeps,
  CheckpointLayer,
  JobRegistryWithDeps,
  AgentWithDeps,
  SubagentWithDeps,
  SubagentRunRegistryWithDeps,
  TurnWithDeps,
  SchedulerLayer,
  TranscriptionLayer,
  EventSinkLayer
);

export const createAppRuntime = () => ManagedRuntime.make(AppLayer);
export type AppRuntime = ReturnType<typeof createAppRuntime>;

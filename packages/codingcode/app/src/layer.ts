import { Effect, Layer, ManagedRuntime } from 'effect';
import { HookLayer } from '@codingcode/hook';
import { RulesLayer } from '@codingcode/rules';
import { SkillLayer, makeSkillTools } from '@codingcode/skill';
import { LlmLayer } from '@codingcode/model';
import { McpLayer } from '@codingcode/mcp';
import { CheckpointLayer, makeCheckpointTools } from '@codingcode/checkpoint';
import { ApprovalLayer, ApprovalWaitLayer } from '@codingcode/approval';
import { EventSinkLayer } from '@codingcode/sink';
import { TodoLayer, makeTodoTools } from '@codingcode/todo';
import { AskWaitLayer, makeAskUserTools } from '@codingcode/askuser';
import { SessionLayer } from '@codingcode/session';
import {
  ToolExecutorLayer,
  ToolRegistryLayer,
  ToolRegistryService,
  makeCoreMetaTools,
} from '@codingcode/tool';
import { FileObservationLayer, makeFsTools } from '@codingcode/fs';
import { makeBashTools } from '@codingcode/bash';
import { JobRegistryLayer, makeJobsTools } from '@codingcode/jobs';
import { WEB_TOOLS } from '@codingcode/web';
import { BrowserSessionLayer, makeBrowserTools } from '@codingcode/browser';
import { PTC_TOOLS } from '@codingcode/ptc';
import { ContextLayer } from '@codingcode/context';
import { MEMORY_TOOLS, MemoryLayer } from '@codingcode/memory';
import { AgentLayer } from '@codingcode/agent';
import {
  SubagentRunnerLayer,
  SubagentRunRegistryLayer,
  makeSubagentTools,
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

const ToolExecutorWithDeps = ToolExecutorLayer.pipe(
  Layer.provide(Layer.mergeAll(HookLayer, ToolRegistryLayer))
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
  TurnWithDeps
);

const AgentWithDeps = AgentLayer.pipe(Layer.provide(AgentServiceLayers));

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

const BuiltinToolsLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* ToolRegistryService;
    const groups = yield* Effect.all([
      makeCoreMetaTools,
      makeFsTools,
      makeBashTools,
      makeJobsTools,
      Effect.succeed(WEB_TOOLS),
      makeBrowserTools,
      Effect.succeed(PTC_TOOLS),
      makeTodoTools,
      makeAskUserTools,
      makeSubagentTools,
      makeSkillTools,
      Effect.succeed(MEMORY_TOOLS),
      makeCheckpointTools,
    ]);
    for (const group of groups) {
      registry.register(...group);
    }
  })
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ToolRegistryLayer,
      InfraLayer,
      SessionLayer,
      ToolExecutorWithDeps,
      CheckpointLayer,
      JobRegistryWithDeps,
      TurnWithDeps,
      SubagentRunRegistryWithDeps
    )
  )
);

export const AppLayer = Layer.mergeAll(
  InfraLayer,
  LlmLayer,
  ApprovalWithDeps,
  SessionLayer,
  ToolRegistryLayer,
  ToolExecutorWithDeps,
  BuiltinToolsLayer,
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

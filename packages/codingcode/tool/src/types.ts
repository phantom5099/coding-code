import { z } from 'zod';
import { Effect } from 'effect';
import type {
  AgentError,
  IncomingPart,
  PermissionMode,
  ToolReturnValue,
} from '@codingcode/util';
import type { ToolCall, ToolDescription } from '@codingcode/model';
import type { McpToolSpec } from '@codingcode/mcp';
import type { SessionLocator, SessionRef } from '@codingcode/session';
import type {
  SandboxConfig,
  SandboxEscalationRequest,
  SandboxPolicy,
  ToolApprovalMetadata,
} from '@codingcode/sandbox';

export type { ToolApprovalMetadata, ToolReturnValue };

export type ToolOutcome =
  | { readonly status: 'ok'; readonly output: string }
  | { readonly status: 'error'; readonly output: string }
  | { readonly status: 'denied'; readonly reason: string };

export interface ToolDefinition<R = never, TArgs = unknown> {
  name: string;
  /** 是否可与同批其它工具并发；省略即 false（fail-closed） */
  concurrencySafe?: boolean;
  /** 历史轮次工具输出是否允许微压缩 */
  compactable?: boolean;
  /** 工具输出是否纳入长期记忆提取转录 */
  includeInMemory?: boolean;
  /** 是否延迟装载完整 Schema，经 tool_search 按需激活 */
  deferLoading?: boolean;
  /** 工具固有的审批动作描述，不由工具名推断 */
  approval?: ToolApprovalMetadata;
  /** 解析参数后的动态危险操作描述 */
  describeOperation?: (args: TArgs) => ToolApprovalMetadata;
  description: string;
  parameters: z.ZodTypeAny;
  execute: (args: TArgs, ctx?: ToolExecCtx) => Effect.Effect<ToolReturnValue, AgentError, R>;
}

/** 泛型工具构造辅助：按 zod schema 自动推导 execute / describeOperation 的 args 类型 */
export function defineTool<R = never, TSchema extends z.ZodTypeAny = z.ZodTypeAny>(def: {
  name: string;
  concurrencySafe?: boolean;
  compactable?: boolean;
  includeInMemory?: boolean;
  deferLoading?: boolean;
  approval?: ToolApprovalMetadata;
  describeOperation?: (args: z.infer<TSchema>) => ToolApprovalMetadata;
  description: string;
  parameters: TSchema;
  execute: (
    args: z.infer<TSchema>,
    ctx?: ToolExecCtx
  ) => Effect.Effect<ToolReturnValue, AgentError, R>;
}): ToolDefinition<R, z.infer<TSchema>> {
  return def;
}

/** 单个工具执行时可见的上下文（封装 SessionLocator，不含编排私有字段 currentTurnId） */
export interface ToolExecCtx {
  readonly session?: SessionLocator;
  readonly signal?: AbortSignal;
  readonly agentName?: string;
  readonly callId?: string;
  readonly sandboxPolicy?: SandboxPolicy;
  readonly permissionMode?: PermissionMode;
  readonly sandbox?: SandboxConfig;
  readonly model: string;
}

/** 批次级工具执行上下文值对象 */
export interface ToolBatchContext {
  readonly session: SessionRef;
  readonly agentName?: string;
  readonly signal?: AbortSignal;
  readonly permissionMode?: PermissionMode;
  readonly sandbox?: SandboxConfig;
  readonly model: string;
}

export interface ToolResultMetadata {
  readonly parts?: readonly IncomingPart[];
  readonly compactable?: boolean;
  readonly includeInMemory?: boolean;
}

export type ToolResult = { readonly id: string; readonly name: string } & ToolOutcome &
  ToolResultMetadata;

export interface ToolRunner {
  readonly name: string;
  readonly concurrencySafe: boolean;
  readonly compactable: boolean;
  readonly includeInMemory: boolean;
  readonly deferLoading: boolean;
  readonly approval: ToolApprovalMetadata;
  readonly describeOperation: (args: unknown) => ToolApprovalMetadata;
  parse(args: unknown): Record<string, unknown>;
  execute(args: unknown, ctx?: ToolExecCtx): Effect.Effect<ToolReturnValue, AgentError>;
}

export type ToolLookup = (name: string) => ToolRunner | undefined;

export interface CreateToolCatalogOptions {
  readonly allowedTools?: ReadonlySet<string>;
  readonly deferUnactivated?: boolean;
  readonly activatedDeferred?: Set<string>;
}

export interface PrepareToolsOptions {
  readonly mcpTools?: McpToolSpec[];
  readonly allowedTools?: ReadonlySet<string>;
  readonly deferUnactivated?: boolean;
  readonly sessionId?: string;
}

export interface ToolCatalog {
  readonly tools: ToolDescription[];
  readonly lookup: ToolLookup;
  searchDeferred?(query: string): ToolDescription[];
}

export interface ParsedToolCall {
  readonly call: ToolCall;
  readonly runner: ToolRunner;
  readonly parsedArgs: Readonly<Record<string, unknown>>;
  readonly argsHash: string;
  readonly operation: ToolApprovalMetadata;
}

export interface PreparedToolCall extends ParsedToolCall {
  readonly sandboxPolicy: SandboxPolicy;
}

export interface PreparedToolEscalation {
  readonly prepared: PreparedToolCall;
  readonly request: SandboxEscalationRequest;
}

export interface PreparedToolBatch {
  readonly prepared: PreparedToolCall[];
  readonly denied: ToolResult[];
  readonly escalations: PreparedToolEscalation[];
}

export interface PrepareToolBatchRequest {
  readonly toolCalls: readonly ToolCall[];
  readonly context: ToolBatchContext;
  readonly toolLookup: ToolLookup;
}

export interface ExecuteToolBatchRequest {
  readonly toolCalls: readonly PreparedToolCall[];
  readonly context: ToolBatchContext;
}

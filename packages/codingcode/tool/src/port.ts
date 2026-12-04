import { Context } from 'effect';
import type { Effect } from 'effect';
import type { AgentError } from '@codingcode/util';
import type { McpToolSpec } from '@codingcode/mcp';
import type { ToolCall, ToolDescription } from '@codingcode/model';
import type {
  ExecuteToolBatchRequest,
  ParsedToolCall,
  PrepareToolBatchRequest,
  PrepareToolsOptions,
  PreparedToolBatch,
  ToolCatalog,
  ToolDefinition,
  ToolLookup,
  ToolResult,
} from './types.js';

export interface ToolRegistryShape {
  register(...definitions: ToolDefinition<any, any>[]): void;
  get(name: string, allowedTools?: ReadonlySet<string>): ToolDefinition<any, any> | undefined;
  list(allowedTools?: ReadonlySet<string>): ToolDefinition<any, any>[];
  describe(allowedTools?: ReadonlySet<string>): ToolDescription[];
}

export class ToolRegistryService extends Context.Tag('ToolRegistry')<
  ToolRegistryService,
  ToolRegistryShape
>() {}

export interface ToolExecutorShape {
  prepare(mcpToolsOrOpts?: McpToolSpec[] | PrepareToolsOptions): Effect.Effect<ToolCatalog>;
  activateTools(sessionId: string, toolNames: readonly string[]): void;
  searchAndActivateDeferred(sessionId: string, query: string): ToolDescription[];
  parseCall(toolCall: ToolCall, toolLookup: ToolLookup): Effect.Effect<ParsedToolCall, AgentError>;
  prepareBatch(req: PrepareToolBatchRequest): Effect.Effect<PreparedToolBatch>;
  executeBatch(req: ExecuteToolBatchRequest): Effect.Effect<ToolResult[], AgentError>;
}

export class ToolExecutorService extends Context.Tag('ToolExecutor')<
  ToolExecutorService,
  ToolExecutorShape
>() {}

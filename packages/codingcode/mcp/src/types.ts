import type { Effect } from 'effect';
import type { AgentError, ConfigScope, ToolReturnValue } from '@codingcode/util';
import type { ConfigMutationOutcome, ScopedConfigEntry } from '@codingcode/infra';

export interface McpServerConfig {
  name: string;
  enabled?: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  concurrency?: number;
  autoReconnect?: boolean;
}

export type McpActivateResult =
  | { readonly ok: true; readonly tools: readonly string[] }
  | { readonly ok: false; readonly error: string };

export type McpConfigOutcome = ConfigMutationOutcome;
export type McpServerEntry = ScopedConfigEntry<McpServerConfig>;

export interface McpRawTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly readOnlyHint: boolean;
}

export interface McpResourceDescriptor {
  readonly server: string;
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpToolSpec {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint: boolean;
  execute(args: Record<string, unknown>): Effect.Effect<ToolReturnValue, AgentError>;
}

export interface CreateMcpServerCommand {
  readonly scope: ConfigScope;
  readonly server: McpServerConfig;
}

export interface UpdateMcpServerCommand {
  readonly scope: ConfigScope;
  readonly name: string;
  readonly server: McpServerConfig;
}

export interface DeleteMcpServerCommand {
  readonly scope: ConfigScope;
  readonly name: string;
}

export interface SetMcpServerEnabledCommand {
  readonly scope: ConfigScope;
  readonly name: string;
  readonly enabled: boolean;
}

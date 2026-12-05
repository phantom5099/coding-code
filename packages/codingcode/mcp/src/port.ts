import { Context } from 'effect';
import type { Effect } from 'effect';
import type { AgentError, ConfigScope, ToolReturnValue } from '@codingcode/util';
import type {
  CreateMcpServerCommand,
  DeleteMcpServerCommand,
  McpActivateResult,
  McpConfigOutcome,
  McpResourceDescriptor,
  McpServerEntry,
  McpToolSpec,
  SetMcpServerEnabledCommand,
  UpdateMcpServerCommand,
} from './types.js';

export interface McpShape {
  syncConnections(projectPath: string): Effect.Effect<void>;
  activateServer(projectPath: string, serverName: string): Effect.Effect<McpActivateResult>;
  listProjectMcpTools(projectPath: string): Effect.Effect<McpToolSpec[]>;
  listResources(projectPath: string, server?: string): Effect.Effect<McpResourceDescriptor[]>;
  readResource(
    projectPath: string,
    server: string,
    uri: string
  ): Effect.Effect<ToolReturnValue, AgentError>;

  listServers(scope: ConfigScope): Effect.Effect<McpServerEntry[]>;
  createServer(cmd: CreateMcpServerCommand): Effect.Effect<McpConfigOutcome>;
  updateServer(cmd: UpdateMcpServerCommand): Effect.Effect<McpConfigOutcome>;
  deleteServer(cmd: DeleteMcpServerCommand): Effect.Effect<McpConfigOutcome>;
  setServerEnabled(cmd: SetMcpServerEnabledCommand): Effect.Effect<void>;
}

export class McpService extends Context.Tag('Mcp')<McpService, McpShape>() {}

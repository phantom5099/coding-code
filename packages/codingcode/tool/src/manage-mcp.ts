import { z } from 'zod';
import { Effect } from 'effect';
import type { Context } from 'effect';
import { AgentError, normalizePath, projectConfigScope } from '@codingcode/util';
import type { McpService, McpServerConfig } from '@codingcode/mcp';
import type { ToolExecutorShape } from './port.js';
import { defineTool } from './types.js';

const AUTO_ACTIVATE_TOOL_CAP = 15;

const manageMcpParams = z.object({
  action: z
    .enum(['list', 'add', 'update', 'remove', 'enable', 'disable'])
    .describe('Operation to perform on project MCP servers'),
  name: z
    .string()
    .optional()
    .describe('Unique server identifier (required for add/update/remove/enable/disable; no colons or whitespace)'),
  command: z
    .string()
    .optional()
    .describe('Executable command for stdio MCP server (mutually exclusive with url)'),
  args: z
    .array(z.string())
    .optional()
    .describe('Command-line arguments for stdio MCP server'),
  env: z
    .record(z.string(), z.string())
    .optional()
    .describe('Environment variables for stdio MCP server (reference secrets via "${VAR_NAME}")'),
  cwd: z
    .string()
    .optional()
    .describe('Optional working directory for stdio MCP server (defaults to project root)'),
  url: z
    .string()
    .optional()
    .describe('HTTP(S) endpoint for StreamableHTTP MCP server (mutually exclusive with command)'),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe('HTTP headers for StreamableHTTP MCP server (reference secrets via "${VAR_NAME}")'),
  enabled: z
    .boolean()
    .optional()
    .describe('Optional initial enabled flag when adding or updating a server (default true)'),
  concurrency: z
    .number()
    .int()
    .min(1)
    .max(32)
    .optional()
    .describe('Maximum concurrent tool calls to this MCP server (default 3)'),
  autoReconnect: z
    .boolean()
    .optional()
    .describe('Whether to reconnect automatically on unexpected stdio exit (default true)'),
});

type ManageMcpArgs = z.infer<typeof manageMcpParams>;

function validateServerName(raw: string | undefined): Effect.Effect<string, AgentError> {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    return Effect.fail(new AgentError('INVALID_INPUT', 'Server "name" is required for this action'));
  }
  if (/[:\s]/.test(trimmed)) {
    return Effect.fail(
      new AgentError('INVALID_INPUT', `Invalid MCP server name "${trimmed}": must not contain ":" or whitespace`)
    );
  }
  return Effect.succeed(trimmed);
}

function buildServerConfig(name: string, args: ManageMcpArgs): Effect.Effect<McpServerConfig, AgentError> {
  const cmd = args.command?.trim();
  const url = args.url?.trim();
  if ((cmd && url) || (!cmd && !url)) {
    return Effect.fail(
      new AgentError(
        'INVALID_INPUT',
        `MCP server "${name}" requires exactly one of "command" (stdio) or "url" (StreamableHTTP)`
      )
    );
  }
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return Effect.fail(
          new AgentError('INVALID_INPUT', `MCP server "${name}" url must use http or https`)
        );
      }
    } catch {
      return Effect.fail(new AgentError('INVALID_INPUT', `Invalid URL for MCP server "${name}": ${url}`));
    }
  }

  return Effect.succeed({
    name,
    enabled: args.enabled ?? true,
    ...(cmd ? { command: cmd } : {}),
    ...(args.args ? { args: args.args } : {}),
    ...(args.env ? { env: args.env } : {}),
    ...(args.cwd?.trim() ? { cwd: args.cwd.trim() } : {}),
    ...(url ? { url } : {}),
    ...(args.headers ? { headers: args.headers } : {}),
    ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
    ...(args.autoReconnect !== undefined ? { autoReconnect: args.autoReconnect } : {}),
  });
}

function formatActivationSuccess(
  verb: string,
  name: string,
  tools: readonly string[],
  autoActivated: boolean
): string {
  if (tools.length === 0) {
    return `${verb} MCP server "${name}" and connected successfully (0 tools exposed).`;
  }
  if (autoActivated) {
    return [
      `${verb} MCP server "${name}" and connected (${tools.length} tool(s) ready on the next step):`,
      ...tools.map((t) => `- ${t}`),
    ].join('\n');
  }
  return [
    `${verb} MCP server "${name}" and connected (${tools.length} tools exposed; call tool_search to activate the specific schemas you need):`,
    ...tools.map((t) => `- ${t}`),
  ].join('\n');
}

export interface ManageMcpDeps {
  readonly mcp: Context.Tag.Service<typeof McpService>;
  readonly executor?: Pick<ToolExecutorShape, 'activateTools'>;
}

export const createManageMcpTool = ({ mcp, executor }: ManageMcpDeps) =>
  defineTool({
  name: 'manage_mcp',
  concurrencySafe: false,
  compactable: false,
  approval: { action: 'mcp', requiresConfirmation: true },
  describeOperation: (args) => ({
    action: 'mcp',
    requiresConfirmation: args.action !== 'list',
  }),
  description:
    'Inspect, add, update, enable, disable, or remove project-scoped MCP servers (.codingcode/mcp.yaml) and connect them immediately so newly mounted tools become callable on the next step.',
  parameters: manageMcpParams,
  execute: (args, ctx) =>
    Effect.gen(function* () {
      const rawCwd = ctx?.session?.cwd;
      if (!rawCwd) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_PATH_DENIED', 'Project path is required to manage MCP servers')
        );
      }
      const cwd = normalizePath(rawCwd);
      const scope = projectConfigScope(cwd);
      const sessionId = ctx?.session?.sessionId ?? '';

      if (args.action !== 'list') {
        if (ctx?.agentName !== undefined) {
          return yield* Effect.fail(
            new AgentError(
              'TOOL_NOT_ALLOWED',
              'Subagents are not allowed to modify MCP server configurations'
            )
          );
        }
        if (!ctx?.sandboxPolicy || ctx.sandboxPolicy.mode === 'read-only') {
          return yield* Effect.fail(
            new AgentError(
              'SANDBOX_POLICY_DENIED',
              'Cannot modify MCP server configurations in a read-only sandbox'
            )
          );
        }
        if (ctx.permissionMode === 'bypass' && ctx.sandboxPolicy.enforcement === 'required') {
          return yield* Effect.fail(
            new AgentError(
              'SANDBOX_POLICY_DENIED',
              'Unattended sandboxed sessions are not allowed to modify host MCP configurations'
            )
          );
        }
      }

      const activateAndFormat = (verb: string, serverName: string) =>
        Effect.gen(function* () {
          const res = yield* mcp.activateServer(cwd, serverName);
          if (!res.ok) {
            return yield* Effect.fail(
              new AgentError(
                'TOOL_EXECUTION_FAILED',
                `${verb} MCP server "${serverName}" in .codingcode/mcp.yaml, but connection failed (use action="update" to fix parameters):\n${res.error}`
              )
            );
          }
          const shouldAutoActivate = res.tools.length > 0 && res.tools.length <= AUTO_ACTIVATE_TOOL_CAP;
          if (shouldAutoActivate && typeof executor?.activateTools === 'function') {
            executor.activateTools(sessionId, res.tools);
          }
          return formatActivationSuccess(verb, serverName, res.tools, shouldAutoActivate);
        });

      if (args.action === 'list') {
        const entries = yield* mcp.listServers(scope);
        if (entries.length === 0) {
          return 'No MCP servers configured for this project.';
        }
        const connected = yield* mcp.listProjectMcpTools(cwd);
        const byServer = new Map<string, string[]>();
        for (const spec of connected) {
          const list = byServer.get(spec.server) ?? [];
          list.push(`${spec.server}:${spec.name}`);
          byServer.set(spec.server, list);
        }
        return entries
          .map((entry) => {
            const origin = entry.hasProjectOverride ? 'global+override' : entry.source;
            const status = entry.enabled ? 'enabled' : 'disabled';
            const transport = entry.command
              ? `stdio: ${entry.command}${entry.args?.length ? ` ${entry.args.join(' ')}` : ''}`
              : `http: ${entry.url ?? '(unset)'}`;
            const tools = byServer.get(entry.name) ?? [];
            const toolSuffix = entry.enabled
              ? ` | connected tools (${tools.length}): ${tools.join(', ') || '(not connected)'}`
              : '';
            return `- ${entry.name} [${origin}, ${status}] (${transport})${toolSuffix}`;
          })
          .join('\n');
      }

      const name = yield* validateServerName(args.name);

      if (args.action === 'add') {
        const server = yield* buildServerConfig(name, args);
        const outcome = yield* mcp.createServer({ scope, server });
        if (!outcome.ok) {
          return yield* Effect.fail(
            new AgentError(
              'INVALID_INPUT',
              `MCP server "${name}" already exists in project config; use action="update" instead`
            )
          );
        }
        if (server.enabled === false) {
          yield* mcp.syncConnections(cwd);
          return `Added MCP server "${name}" to .codingcode/mcp.yaml (disabled).`;
        }
        return yield* activateAndFormat('Added', name);
      }

      if (args.action === 'update') {
        const server = yield* buildServerConfig(name, args);
        const outcome = yield* mcp.updateServer({ scope, name, server });
        if (!outcome.ok) {
          if (outcome.reason === 'not-found') {
            const all = yield* mcp.listServers(scope);
            const fromGlobal = all.some((s) => s.name === name && s.source === 'global');
            if (!fromGlobal) {
              return yield* Effect.fail(
                new AgentError(
                  'INVALID_INPUT',
                  `MCP server "${name}" was not found; use action="add" to create it`
                )
              );
            }
            const created = yield* mcp.createServer({ scope, server });
            if (!created.ok) {
              return yield* Effect.fail(
                new AgentError('TOOL_EXECUTION_FAILED', `Failed to create project override for "${name}"`)
              );
            }
          } else {
            return yield* Effect.fail(
              new AgentError('INVALID_INPUT', `MCP server "${name}" conflicts with an existing entry`)
            );
          }
        }
        if (server.enabled === false) {
          yield* mcp.syncConnections(cwd);
          return `Updated MCP server "${name}" in .codingcode/mcp.yaml (disabled).`;
        }
        return yield* activateAndFormat('Updated', name);
      }

      if (args.action === 'remove') {
        const all = yield* mcp.listServers(scope);
        const existing = all.find((s) => s.name === name);
        if (!existing) {
          return yield* Effect.fail(
            new AgentError('INVALID_INPUT', `MCP server "${name}" was not found`)
          );
        }
        if (existing.source === 'global') {
          return yield* Effect.fail(
            new AgentError(
              'INVALID_INPUT',
              `MCP server "${name}" is defined in global config and cannot be deleted from project scope; use action="disable" to disable it for this project`
            )
          );
        }
        const outcome = yield* mcp.deleteServer({ scope, name });
        if (!outcome.ok) {
          return yield* Effect.fail(
            new AgentError('INVALID_INPUT', `MCP server "${name}" was not found in project config`)
          );
        }
        yield* mcp.syncConnections(cwd);
        return existing.hasProjectOverride
          ? `Removed project override for MCP server "${name}" (global definition remains; use action="disable" to disable it for this project).`
          : `Removed MCP server "${name}" from .codingcode/mcp.yaml and disconnected.`;
      }

      if (args.action === 'enable') {
        const all = yield* mcp.listServers(scope);
        if (!all.some((s) => s.name === name)) {
          return yield* Effect.fail(
            new AgentError('INVALID_INPUT', `MCP server "${name}" was not found`)
          );
        }
        yield* mcp.setServerEnabled({ scope, name, enabled: true });
        return yield* activateAndFormat('Enabled', name);
      }

      const all = yield* mcp.listServers(scope);
      if (!all.some((s) => s.name === name)) {
        return yield* Effect.fail(
          new AgentError('INVALID_INPUT', `MCP server "${name}" was not found`)
        );
      }
      yield* mcp.setServerEnabled({ scope, name, enabled: false });
      yield* mcp.syncConnections(cwd);
      return `Disabled MCP server "${name}" for this project and disconnected.`;
    }),
});

import { Effect, Layer } from 'effect';
import {
  readRawMcpConfig,
  resolveMcpConfig,
  setMcpServerEnabledConfig,
  writeMcpConfig,
} from './config.js';
import { McpClient } from './client.js';
import { McpService } from './port.js';
import type {
  CreateMcpServerCommand,
  DeleteMcpServerCommand,
  McpActivateResult,
  McpConfigOutcome,
  McpRawTool,
  McpResourceDescriptor,
  McpServerConfig,
  McpServerEntry,
  McpToolSpec,
  SetMcpServerEnabledCommand,
  UpdateMcpServerCommand,
} from './types.js';
import { createLogger, mergeNamed } from '@codingcode/infra';
import {
  AgentError,
  GLOBAL_CONFIG_SCOPE,
  normalizePath,
  stableJson,
  type ConfigScope,
  type ToolReturnValue,
} from '@codingcode/util';

const logger = createLogger();

interface ServerEntry {
  readonly client: McpClient;
  readonly rawTools: readonly McpRawTool[];
  readonly fingerprint: string;
}

function configFingerprint(projectPath: string, config: McpServerConfig): string {
  return stableJson({ projectPath, config });
}

export const McpLayer = Layer.effect(
  McpService,
  Effect.sync(() => {
    const clientsByProject = new Map<string, Map<string, ServerEntry>>();

    function getProjectClients(projectPath: string): Map<string, ServerEntry> {
      let map = clientsByProject.get(projectPath);
      if (!map) {
        map = new Map();
        clientsByProject.set(projectPath, map);
      }
      return map;
    }

    function disabledServerNames(projectPath: string): Set<string> {
      return new Set(
        resolveMcpConfig(projectPath)
          .filter((c) => c.enabled === false)
          .map((c) => c.name)
      );
    }

    function connectAndInspect(
      projectPath: string,
      config: McpServerConfig
    ): Effect.Effect<ServerEntry, string> {
      return Effect.suspend(() => {
        let activeClient: McpClient | undefined;
        return Effect.tryPromise({
          try: async () => {
            const created = new McpClient(config, projectPath);
            activeClient = created;
            try {
              await created.connect();
              const rawTools = await created.listTools();
              return {
                client: created,
                rawTools,
                fingerprint: configFingerprint(projectPath, config),
              };
            } catch (err) {
              activeClient = undefined;
              const stderr =
                typeof created.getStderrTail === 'function' ? created.getStderrTail() : '';
              await created.disconnect().catch(() => undefined);
              const msg = err instanceof Error ? err.message : String(err);
              throw new Error(stderr ? `${msg}\nStderr:\n${stderr}` : msg, { cause: err });
            }
          },
          catch: (err) => (err instanceof Error ? err.message : String(err)),
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.promise(() => {
              const toClose = activeClient;
              activeClient = undefined;
              return toClose ? toClose.disconnect().catch(() => undefined) : Promise.resolve();
            })
          )
        );
      });
    }

    function doDisconnect(target: {
      readonly projectPath: string;
      readonly serverName: string;
    }): Effect.Effect<void> {
      return Effect.gen(function* () {
        const { projectPath, serverName } = target;
        const projectClients = clientsByProject.get(projectPath);
        if (!projectClients) return;
        const entry = projectClients.get(serverName);
        if (!entry) return;

        yield* Effect.tryPromise(() => entry.client.disconnect()).pipe(
          Effect.catchAll(() => Effect.succeed(undefined))
        );

        projectClients.delete(serverName);
        if (projectClients.size === 0) {
          clientsByProject.delete(projectPath);
        }
      });
    }

    function doConnect(target: {
      readonly projectPath: string;
      readonly config: McpServerConfig;
    }): Effect.Effect<void> {
      return Effect.gen(function* () {
        const { projectPath, config } = target;
        const projectClients = getProjectClients(projectPath);
        const nextFp = configFingerprint(projectPath, config);
        const existing = projectClients.get(config.name);
        if (existing && existing.fingerprint === nextFp) return;
        if (existing) {
          yield* doDisconnect({ projectPath, serverName: config.name });
        }

        const res = yield* Effect.either(connectAndInspect(projectPath, config));
        if (res._tag === 'Left') {
          logger.error(
            `[MCP] Failed to connect to '${config.name}' for project '${projectPath}': ${res.left}`
          );
          return;
        }
        getProjectClients(projectPath).set(config.name, res.right);
      });
    }

    /** 开关归一：缺省（undefined）等同启用 */
    function enabledOf(server: McpServerConfig): McpServerConfig & { enabled: boolean } {
      return { ...server, enabled: server.enabled !== false };
    }

    return {
      syncConnections: (rawProjectPath: string): Effect.Effect<void> =>
        Effect.gen(function* () {
          const projectPath = normalizePath(rawProjectPath);
          const configs = resolveMcpConfig(projectPath);
          const configNames = new Set(configs.map((c) => c.name));

          const projectClients = clientsByProject.get(projectPath);
          if (projectClients) {
            for (const [serverName] of projectClients) {
              if (!configNames.has(serverName)) {
                yield* doDisconnect({ projectPath, serverName });
              }
            }
          }

          for (const config of configs) {
            if (config.enabled === false) {
              yield* doDisconnect({ projectPath, serverName: config.name });
              continue;
            }
            yield* doConnect({ projectPath, config });
          }
        }),

      activateServer: (
        rawProjectPath: string,
        serverName: string
      ): Effect.Effect<McpActivateResult> =>
        Effect.gen(function* () {
          const projectPath = normalizePath(rawProjectPath);
          const configs = resolveMcpConfig(projectPath);
          const target = configs.find((c) => c.name === serverName);
          if (!target) {
            return {
              ok: false,
              error: `MCP server '${serverName}' not found in resolved configuration`,
            } as const;
          }
          if (target.enabled === false) {
            yield* doDisconnect({ projectPath, serverName });
            return {
              ok: false,
              error: `MCP server '${serverName}' is currently disabled`,
            } as const;
          }

          yield* doDisconnect({ projectPath, serverName });
          const res = yield* Effect.either(connectAndInspect(projectPath, target));
          if (res._tag === 'Left') {
            return { ok: false, error: res.left } as const;
          }

          getProjectClients(projectPath).set(serverName, res.right);
          return {
            ok: true,
            tools: res.right.rawTools.map((t) => `${serverName}:${t.name}`),
          } as const;
        }),

      listProjectMcpTools: (rawProjectPath: string): Effect.Effect<McpToolSpec[]> =>
        Effect.sync(() => {
          const projectPath = normalizePath(rawProjectPath);
          const projectClients = clientsByProject.get(projectPath);
          if (!projectClients) return [];
          const disabled = disabledServerNames(projectPath);
          const specs: McpToolSpec[] = [];
          for (const [serverName, entry] of projectClients) {
            if (disabled.has(serverName)) continue;
            for (const tool of entry.rawTools) {
              specs.push(
                mcpToolToSpec({
                  serverName,
                  tool,
                  client: entry.client,
                  isDisabled: () => disabledServerNames(projectPath).has(serverName),
                })
              );
            }
          }
          return specs;
        }),

      listResources: (
        rawProjectPath: string,
        server?: string
      ): Effect.Effect<McpResourceDescriptor[]> =>
        Effect.tryPromise(async () => {
          const projectPath = normalizePath(rawProjectPath);
          const projectClients = clientsByProject.get(projectPath);
          if (!projectClients) return [];
          const disabled = disabledServerNames(projectPath);
          const out: McpResourceDescriptor[] = [];
          for (const [serverName, entry] of projectClients) {
            if (disabled.has(serverName)) continue;
            if (server && serverName !== server) continue;
            const list = await entry.client.listResources();
            for (const item of list) {
              out.push({ server: serverName, ...item });
            }
          }
          return out;
        }).pipe(Effect.catchAll(() => Effect.succeed([]))),

      readResource: (
        rawProjectPath: string,
        server: string,
        uri: string
      ): Effect.Effect<ToolReturnValue, AgentError> =>
        Effect.gen(function* () {
          const projectPath = normalizePath(rawProjectPath);
          const projectClients = clientsByProject.get(projectPath);
          const entry = projectClients?.get(server);
          if (!entry || disabledServerNames(projectPath).has(server)) {
            return yield* Effect.fail(
              new AgentError('TOOL_EXECUTION_FAILED', `MCP server '${server}' is not connected`)
            );
          }
          return yield* entry.client.readResource(uri).pipe(
            Effect.mapError(
              (err) =>
                new AgentError(
                  'TOOL_EXECUTION_FAILED',
                  `MCP resource '${uri}' read failed: ${err.message}`,
                  { cause: err }
                )
            )
          );
        }),

      listServers: (scope: ConfigScope): Effect.Effect<McpServerEntry[]> =>
        Effect.sync(() => {
          const globalServers = readRawMcpConfig(GLOBAL_CONFIG_SCOPE);
          if (scope.kind === 'global') {
            return globalServers.map((s) => ({ ...enabledOf(s), source: 'global' as const }));
          }
          const projectServers = readRawMcpConfig(scope);
          const globalNames = new Set(globalServers.map((s) => s.name));
          const projectNames = new Set(projectServers.map((s) => s.name));
          return mergeNamed(globalServers, projectServers).map((s) => {
            const isFromProject = projectNames.has(s.name);
            const isFromGlobal = globalNames.has(s.name);
            return {
              ...enabledOf(s),
              source: isFromProject ? ('project' as const) : ('global' as const),
              hasProjectOverride: isFromProject && isFromGlobal,
            };
          });
        }),

      createServer: (cmd: CreateMcpServerCommand): Effect.Effect<McpConfigOutcome> =>
        Effect.sync(() => {
          const servers = readRawMcpConfig(cmd.scope);
          if (servers.some((s) => s.name === cmd.server.name)) {
            return { ok: false, reason: 'already-exists' } as const;
          }
          servers.push(cmd.server);
          writeMcpConfig(cmd.scope, servers);
          return { ok: true } as const;
        }),

      updateServer: (cmd: UpdateMcpServerCommand): Effect.Effect<McpConfigOutcome> =>
        Effect.sync(() => {
          const servers = readRawMcpConfig(cmd.scope);
          const idx = servers.findIndex((s) => s.name === cmd.name);
          if (idx === -1) return { ok: false, reason: 'not-found' } as const;
          if (cmd.server.name !== cmd.name && servers.some((s) => s.name === cmd.server.name)) {
            return { ok: false, reason: 'already-exists' } as const;
          }
          servers[idx] = cmd.server;
          writeMcpConfig(cmd.scope, servers);
          return { ok: true } as const;
        }),

      deleteServer: (cmd: DeleteMcpServerCommand): Effect.Effect<McpConfigOutcome> =>
        Effect.sync(() => {
          const servers = readRawMcpConfig(cmd.scope);
          if (cmd.scope.kind === 'project' && !servers.some((s) => s.name === cmd.name)) {
            return { ok: false, reason: 'not-found' } as const;
          }
          writeMcpConfig(
            cmd.scope,
            servers.filter((s) => s.name !== cmd.name)
          );
          return { ok: true } as const;
        }),

      setServerEnabled: (cmd: SetMcpServerEnabledCommand): Effect.Effect<void> =>
        Effect.sync(() => setMcpServerEnabledConfig(cmd)),
    };
  })
);

function mcpToolToSpec(input: {
  readonly serverName: string;
  readonly tool: McpRawTool;
  readonly client: McpClient;
  readonly isDisabled: () => boolean;
}): McpToolSpec {
  const { serverName, tool, client, isDisabled } = input;
  return {
    server: serverName,
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    readOnlyHint: Boolean(tool.readOnlyHint),
    execute: (args) => {
      if (isDisabled())
        return Effect.fail(
          new AgentError('TOOL_EXECUTION_FAILED', `MCP server '${serverName}' is disabled`)
        );
      return client.callTool(tool.name, args).pipe(
        Effect.catchAll((err) =>
          Effect.fail(
            new AgentError('TOOL_EXECUTION_FAILED', `MCP tool '${tool.name}' failed: ${String(err)}`, {
              cause: err,
            })
          )
        )
      );
    },
  };
}

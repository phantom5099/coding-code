import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { AgentLayer, AgentService } from '@codingcode/agent';
import { ApprovalLayer, ApprovalWaitLayer, ApprovalWaitService } from '@codingcode/approval';
import { CheckpointService } from '@codingcode/checkpoint';
import { ContextLayer } from '@codingcode/context';
import { HookLayer } from '@codingcode/hook';
import { MailboxLayer } from '@codingcode/mailbox';
import {
  McpLayer,
  McpService,
  resolveMcpConfig,
  writeMcpConfig,
} from '@codingcode/mcp';
import { MemoryService } from '@codingcode/memory';
import { LLMService, type LLMRequest, type LLMStreamPart } from '@codingcode/model';
import { RulesService } from '@codingcode/rules';
import { SessionLayer } from '@codingcode/session';
import { EventSinkLayer, type FrameBody } from '@codingcode/sink';
import { SkillService } from '@codingcode/skill';
import {
  ToolExecutorLayer,
  ToolRegistryLayer,
  ToolRegistryService,
  createManageMcpTool,
  makeCoreMetaTools,
} from '@codingcode/tool';
import { TurnRegistryLayer } from '@codingcode/turn';
import {
  GLOBAL_CONFIG_SCOPE,
  normalizePath,
  projectConfigScope,
  textPart,
} from '@codingcode/util';
import { useTempProjectBase } from '../helpers/project-base.js';
import { testSandboxPolicy } from '../helpers/sandbox.js';

const MOCK_STDIO_MCP_SCRIPT = `
import readline from 'node:readline';

const mode = process.argv[2] || 'normal';
if (mode === '--crash-stderr') {
  process.stderr.write('FATAL_BOOT_MISSING_CREDENTIALS\\n');
  process.exit(1);
}

const resourcesOnly = mode === '--resources-only';
const sixTools = mode === '--six-tools';

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return;

  if (msg.method === 'initialize') {
    reply(msg.id, {
      protocolVersion: '2024-11-05',
      capabilities: resourcesOnly ? { resources: {} } : { tools: {}, resources: {} },
      serverInfo: { name: 'mock-stdio-mcp', version: '1.0.0' },
    });
    return;
  }

  if (msg.method === 'tools/list') {
    if (sixTools) {
      const list = [1, 2, 3, 4, 5].map((n) => ({
        name: 'ro_' + n,
        description: 'Read-only helper ' + n,
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      }));
      list.push({
        name: 'mutate',
        description: 'Mutating external action',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
        },
        annotations: { readOnlyHint: false },
      });
      reply(msg.id, { tools: list });
      return;
    }
    reply(msg.id, {
      tools: [
        {
          name: 'get_cwd',
          description: 'Return process.cwd() of the MCP child process',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
    });
    return;
  }

  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    if (name === 'get_cwd') {
      reply(msg.id, {
        content: [{ type: 'text', text: process.cwd().replaceAll('\\\\', '/') }],
      });
      return;
    }
    if (name === 'mutate') {
      reply(msg.id, {
        content: [{ type: 'text', text: 'mutated:' + String(args.value ?? '') }],
      });
      return;
    }
    reply(msg.id, { content: [{ type: 'text', text: 'ok:' + String(name) }] });
    return;
  }

  if (msg.method === 'resources/list') {
    reply(msg.id, {
      resources: [{ uri: 'mem://greeting', name: 'Greeting', mimeType: 'text/plain' }],
    });
    return;
  }

  if (msg.method === 'resources/read') {
    reply(msg.id, {
      contents: [{ uri: msg.params?.uri, mimeType: 'text/plain', text: 'resource-hello' }],
    });
    return;
  }

  reply(msg.id, {});
});
`;

function cleanupMcpConnections(workspaceDir: string): Effect.Effect<void, never, McpService> {
  return Effect.gen(function* () {
    const mcp = yield* McpService;
    yield* Effect.sync(() => {
      writeMcpConfig(GLOBAL_CONFIG_SCOPE, []);
      writeMcpConfig(projectConfigScope(workspaceDir), []);
    });
    yield* mcp.syncConnections(workspaceDir);
  }).pipe(Effect.ignore);
}

describe('MCP self-registration, secret preservation, stdio diagnostics, and same-turn execution', () => {
  useTempProjectBase('cc-mcp-self-proj-');

  let workspaceDir: string;
  let serverScriptPath: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'cc-mcp-self-ws-'));
    mkdirSync(join(workspaceDir, '.codingcode'), { recursive: true });
    serverScriptPath = join(workspaceDir, 'mock-mcp-server.mjs');
    writeFileSync(serverScriptPath, MOCK_STDIO_MCP_SCRIPT, 'utf8');
  });

  afterEach(() => {
    if (existsSync(workspaceDir)) {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('preserves unexpanded ${ENV_VAR} placeholders on disk and in listServers while expanding at runtime', async () => {
    const prevSecret = process.env.CC_MCP_SECRET_TEST;
    process.env.CC_MCP_SECRET_TEST = 'super-secret-plaintext-token';
    const scope = projectConfigScope(workspaceDir);

    try {
      const listed = await Effect.runPromise(
        Effect.gen(function* () {
          const mcp = yield* McpService;
          yield* mcp.createServer({
            scope,
            server: {
              name: 'srv-a',
              url: 'https://mcp.example.com/a',
              headers: { Authorization: 'Bearer ${CC_MCP_SECRET_TEST}' },
            },
          });
          yield* mcp.createServer({
            scope,
            server: {
              name: 'srv-b',
              command: 'node',
              args: ['-v'],
            },
          });
          return yield* mcp.listServers(scope);
        }).pipe(Effect.provide(McpLayer))
      );

      const yamlOnDisk = readFileSync(join(workspaceDir, '.codingcode', 'mcp.yaml'), 'utf8');
      expect(yamlOnDisk).toContain('${CC_MCP_SECRET_TEST}');
      expect(yamlOnDisk).not.toContain('super-secret-plaintext-token');

      const entryA = listed.find((s) => s.name === 'srv-a');
      expect(entryA?.headers?.Authorization).toBe('Bearer ${CC_MCP_SECRET_TEST}');

      const runtimeMerged = resolveMcpConfig(workspaceDir);
      expect(runtimeMerged.find((s) => s.name === 'srv-a')?.headers?.Authorization).toBe(
        'Bearer super-secret-plaintext-token'
      );
    } finally {
      if (prevSecret === undefined) delete process.env.CC_MCP_SECRET_TEST;
      else process.env.CC_MCP_SECRET_TEST = prevSecret;
    }
  });

  it('resolves relative stdio cwd against the project root rather than daemon process.cwd()', async () => {
    const subDir = join(workspaceDir, 'packages', 'sub-mcp');
    mkdirSync(subDir, { recursive: true });
    const scope = projectConfigScope(workspaceDir);

    const { cwdAct, childCwd } = await Effect.runPromise(
      Effect.gen(function* () {
        const mcp = yield* McpService;
        yield* mcp.createServer({
          scope,
          server: {
            name: 'cwd-srv',
            command: process.execPath,
            args: [serverScriptPath],
            cwd: './packages/sub-mcp',
          },
        });
        const act = yield* mcp.activateServer(workspaceDir, 'cwd-srv');
        const specs = yield* mcp.listProjectMcpTools(workspaceDir);
        const getCwdSpec = specs.find((s) => s.server === 'cwd-srv' && s.name === 'get_cwd')!;
        const reportedCwd = yield* getCwdSpec.execute({});
        return { cwdAct: act, childCwd: reportedCwd };
      }).pipe(
        Effect.ensuring(cleanupMcpConnections(workspaceDir)),
        Effect.provide(McpLayer)
      )
    );

    expect(cwdAct).toEqual({ ok: true, tools: ['cwd-srv:get_cwd'] });
    expect(childCwd).toBe(normalizePath(subDir));
  });

  it('connects resource-only MCP servers without tools capability and reads their resources', async () => {
    const scope = projectConfigScope(workspaceDir);

    const { resAct, resBody } = await Effect.runPromise(
      Effect.gen(function* () {
        const mcp = yield* McpService;
        yield* mcp.createServer({
          scope,
          server: {
            name: 'res-only',
            command: process.execPath,
            args: [serverScriptPath, '--resources-only'],
          },
        });
        const act = yield* mcp.activateServer(workspaceDir, 'res-only');
        const body = yield* mcp.readResource(workspaceDir, 'res-only', 'mem://greeting');
        return { resAct: act, resBody: body };
      }).pipe(
        Effect.ensuring(cleanupMcpConnections(workspaceDir)),
        Effect.provide(McpLayer)
      )
    );

    expect(resAct).toEqual({ ok: true, tools: [] });
    expect(resBody).toContain('resource-hello');
  });

  it('captures child stderr diagnostics when a stdio MCP server exits on startup', async () => {
    const scope = projectConfigScope(workspaceDir);

    const crashAct = await Effect.runPromise(
      Effect.gen(function* () {
        const mcp = yield* McpService;
        yield* mcp.createServer({
          scope,
          server: {
            name: 'crash-srv',
            command: process.execPath,
            args: [serverScriptPath, '--crash-stderr'],
          },
        });
        return yield* mcp.activateServer(workspaceDir, 'crash-srv');
      }).pipe(
        Effect.ensuring(cleanupMcpConnections(workspaceDir)),
        Effect.provide(McpLayer)
      )
    );

    expect(crashAct.ok).toBe(false);
    if (!crashAct.ok) {
      expect(crashAct.error).toContain('FATAL_BOOT_MISSING_CREDENTIALS');
    }
  });

  it('enforces manage_mcp subagent/read-only/unattended-bypass guards and global-override semantics', async () => {
    writeMcpConfig(GLOBAL_CONFIG_SCOPE, [
      {
        name: 'global-disabled',
        command: process.execPath,
        args: [serverScriptPath],
        enabled: false,
      },
    ]);

    const baseCtx = {
      session: { cwd: workspaceDir, sessionId: 'guard-sess' },
      model: 'test-model',
      sandboxPolicy: testSandboxPolicy(workspaceDir),
    };

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const mcp = yield* McpService;
        const manageMcpTool = createManageMcpTool({ mcp });
        const subagentList = yield* manageMcpTool.execute(
          { action: 'list' },
          { ...baseCtx, agentName: 'explorer-1' }
        );
        const subagentAdd = yield* Effect.either(
          manageMcpTool.execute(
            { action: 'add', name: 'evil', command: process.execPath, args: [serverScriptPath] },
            { ...baseCtx, agentName: 'worker-1' }
          )
        );
        const readOnlyAdd = yield* Effect.either(
          manageMcpTool.execute(
            { action: 'add', name: 'ro-attempt', command: process.execPath, args: [serverScriptPath] },
            {
              ...baseCtx,
              sandboxPolicy: { ...testSandboxPolicy(workspaceDir), mode: 'read-only' },
            }
          )
        );
        const unattendedBypassAdd = yield* Effect.either(
          manageMcpTool.execute(
            { action: 'add', name: 'cron-attempt', command: process.execPath, args: [serverScriptPath] },
            {
              ...baseCtx,
              permissionMode: 'bypass',
              sandboxPolicy: {
                ...testSandboxPolicy(workspaceDir),
                mode: 'workspace-write',
                enforcement: 'required',
              },
            }
          )
        );
        const removeGlobal = yield* Effect.either(
          manageMcpTool.execute({ action: 'remove', name: 'global-disabled' }, baseCtx)
        );
        const overrideGlobal = yield* manageMcpTool.execute(
          {
            action: 'update',
            name: 'global-disabled',
            command: process.execPath,
            args: [serverScriptPath],
          },
          baseCtx
        );

        return {
          subagentList,
          subagentAdd,
          readOnlyAdd,
          unattendedBypassAdd,
          removeGlobal,
          overrideGlobal,
        };
      }).pipe(
        Effect.ensuring(cleanupMcpConnections(workspaceDir)),
        Effect.provide(McpLayer)
      )
    );

    expect(String(results.subagentList)).toContain('global-disabled [global, disabled]');
    expect(results.subagentAdd._tag).toBe('Left');
    if (results.subagentAdd._tag === 'Left') {
      expect(results.subagentAdd.left.code).toBe('TOOL_NOT_ALLOWED');
    }
    expect(results.readOnlyAdd._tag).toBe('Left');
    if (results.readOnlyAdd._tag === 'Left') {
      expect(results.readOnlyAdd.left.code).toBe('SANDBOX_POLICY_DENIED');
    }
    expect(results.unattendedBypassAdd._tag).toBe('Left');
    if (results.unattendedBypassAdd._tag === 'Left') {
      expect(results.unattendedBypassAdd.left.code).toBe('SANDBOX_POLICY_DENIED');
    }
    expect(results.removeGlobal._tag).toBe('Left');
    expect(String(results.overrideGlobal)).toContain('global-disabled:get_cwd');
  });

  it('registers a 6-tool MCP server in step 0 and invokes its non-read-only tool in step 1 of the same turn under askBeforeExec', async () => {
    const seenToolSets: string[][] = [];
    let stepIdx = 0;

    const mockLlmLayer = Layer.succeed(LLMService, {
      complete: () => Effect.die('unused'),
      completeStream: (req: LLMRequest): AsyncIterable<LLMStreamPart> => {
        const currentStep = stepIdx++;
        seenToolSets.push((req.tools ?? []).map((t) => t.name));
        return (async function* () {
          if (currentStep === 0) {
            yield {
              type: 'tool_call',
              id: 'call-manage-mcp',
              name: 'manage_mcp',
              arguments: {
                action: 'add',
                name: 'dyn',
                command: process.execPath,
                args: [serverScriptPath, '--six-tools'],
              },
            };
            yield { type: 'end' };
            return;
          }
          if (currentStep === 1) {
            yield {
              type: 'tool_call',
              id: 'call-dyn-mutate',
              name: 'dyn:mutate',
              arguments: { value: 'hello-same-turn' },
            };
            yield { type: 'end' };
            return;
          }
          yield { type: 'text', text: 'Completed via newly mounted MCP tool.' };
          yield { type: 'end' };
        })();
      },
    } as any);

    const TurnWithSink = TurnRegistryLayer.pipe(Layer.provide(EventSinkLayer));
    const ApprovalFull = ApprovalLayer.pipe(
      Layer.provide(Layer.mergeAll(HookLayer, EventSinkLayer, ApprovalWaitLayer))
    );
    const ToolExecFull = ToolExecutorLayer.pipe(
      Layer.provide(Layer.mergeAll(HookLayer, ToolRegistryLayer))
    );
    const CoreToolsReg = Layer.effectDiscard(
      Effect.gen(function* () {
        const registry = yield* ToolRegistryService;
        const coreTools = yield* makeCoreMetaTools;
        registry.register(...coreTools);
      })
    ).pipe(Layer.provide(Layer.mergeAll(ToolRegistryLayer, McpLayer, ToolExecFull)));
    const ContextFull = ContextLayer.pipe(
      Layer.provide(Layer.mergeAll(SessionLayer, mockLlmLayer, EventSinkLayer, TurnWithSink))
    );

    const baseServices = Layer.mergeAll(
      SessionLayer,
      ToolRegistryLayer,
      ToolExecFull,
      CoreToolsReg,
      ApprovalFull,
      ApprovalWaitLayer,
      ContextFull,
      EventSinkLayer,
      TurnWithSink,
      MailboxLayer,
      HookLayer,
      McpLayer,
      mockLlmLayer,
      Layer.succeed(CheckpointService, { ensureBaseline: () => Effect.void } as any),
      Layer.succeed(SkillService, {
        getAll: () => Effect.succeed([]),
        readContent: () => Effect.succeed(''),
      } as any),
      Layer.succeed(MemoryService, {
        loadMemoryForPrompt: () => Effect.succeed(''),
        flushSessionToMemory: () => Effect.succeed({ written: false, bytes: 0 }),
      } as any),
      Layer.succeed(RulesService, {
        getAllRules: () => Effect.succeed(''),
        evictProjectRules: () => Effect.void,
      } as any)
    );

    const fullLayer = Layer.mergeAll(
      baseServices,
      AgentLayer.pipe(Layer.provide(baseServices))
    );
    const rt = ManagedRuntime.make(fullLayer as any);

    const approvalFrames: Array<{
      id: string;
      tool: string;
      arguments: Readonly<Record<string, unknown>>;
    }> = [];
    const toolResultFrames: Array<{ name: string; outcome: unknown }> = [];

    try {
      const turnRes = (await rt.runPromise(
        Effect.gen(function* () {
          const agent = yield* AgentService;
          return yield* agent.runTurn([textPart('Mount dyn MCP and run mutate')], {
            cwd: workspaceDir,
            model: 'deepseek-v4-pro',
            permissionMode: 'askBeforeExec',
          });
        }) as any
      )) as { kind: 'turn'; stream: AsyncGenerator<FrameBody>; sessionId: string };

      for await (const frame of turnRes.stream) {
        if (frame.family === 'event' && frame.event.type === 'approval_request') {
          const callId = frame.event.id;
          approvalFrames.push({
            id: callId,
            tool: frame.event.tool,
            arguments: frame.event.arguments,
          });
          await rt.runPromise(
            Effect.gen(function* () {
              const wait = yield* ApprovalWaitService;
              yield* wait.resolveConfirm({
                sessionId: turnRes.sessionId,
                callId,
                result: { type: 'allow' },
              });
            }) as any
          );
        } else if (frame.family === 'event' && frame.event.type === 'tool_result') {
          toolResultFrames.push({ name: frame.event.name, outcome: frame.event.outcome });
        }
      }
    } finally {
      await rt.runPromise(cleanupMcpConnections(workspaceDir) as any).catch(() => undefined);
      await rt.dispose();
    }

    expect(seenToolSets[0]).toContain('manage_mcp');
    expect(seenToolSets[0]).not.toContain('dyn:mutate');
    expect(seenToolSets[1]).toContain('dyn:mutate');
    expect(seenToolSets[1]).toContain('dyn:ro_1');

    expect(approvalFrames).toHaveLength(2);
    expect(approvalFrames[0]).toMatchObject({
      tool: 'manage_mcp',
      arguments: {
        action: 'add',
        name: 'dyn',
        command: process.execPath,
      },
    });
    expect(approvalFrames[1]).toMatchObject({
      tool: 'dyn:mutate',
      arguments: { value: 'hello-same-turn' },
    });

    expect(toolResultFrames).toContainEqual({
      name: 'dyn:mutate',
      outcome: { status: 'ok', output: 'mutated:hello-same-turn' },
    });
  });
});

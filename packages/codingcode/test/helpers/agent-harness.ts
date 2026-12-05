import { Effect, Layer } from 'effect';
import { AgentLayer } from '@codingcode/agent';
import { createToolCatalog } from '@codingcode/tool';
import { ALL_BUILTIN_TOOLS } from './builtin-tools.js';
import { AgentService } from '@codingcode/agent';
import { ApprovalService } from '@codingcode/approval';
import { CheckpointService } from '@codingcode/checkpoint';
import { ContextService } from '@codingcode/context';
import { HookService } from '@codingcode/hook';
import { LLMService } from '@codingcode/model';
import { McpService } from '@codingcode/mcp';
import { MemoryService } from '@codingcode/memory';
import { RulesService } from '@codingcode/rules';
import { SessionService } from '@codingcode/session';
import { EventSinkService } from '@codingcode/sink';
import { EventSinkLayer } from '@codingcode/sink';
import { MailboxLayer } from '@codingcode/mailbox';
import { SkillService } from '@codingcode/skill';
import { SubagentRunnerService } from '@codingcode/subagent';
import { TodoService } from '@codingcode/todo';
import { ToolExecutorService } from '@codingcode/tool';
import { TurnRegistryLayer } from '@codingcode/turn';
import type { FrameBody, RuntimeEvent, Transition } from '@codingcode/sink';
import type { TokenUsage, LLMStreamPart } from '@codingcode/model';
import type { SessionLocator, SessionStoreState, SessionRef } from '@codingcode/session';
import type { IncomingPart } from '@codingcode/model';
import { incomingText } from './parts.js';

// ---- LLM 部件构造器 ----

export function llmStream(...parts: LLMStreamPart[]): AsyncIterable<LLMStreamPart> {
  return (async function* () {
    for (const p of parts) yield p;
  })();
}

export function pText(text: string): LLMStreamPart {
  return { type: 'text', text };
}

export function pToolCall(
  id: string,
  name: string,
  args: Record<string, unknown> = {}
): LLMStreamPart {
  return { type: 'tool_call', id, name, arguments: args };
}

export function pEnd(usage?: TokenUsage): LLMStreamPart {
  return usage ? { type: 'end', usage } : { type: 'end' };
}

// ---- FrameBody 抽取器 ----

export type EventOf<T extends RuntimeEvent['type']> = Extract<RuntimeEvent, { type: T }>;
export type TransitionOf<T extends Transition['to']> = Extract<Transition, { to: T }>;

function eventOf<T extends RuntimeEvent['type']>(
  events: readonly FrameBody[],
  type: T
): EventOf<T>[] {
  const out: EventOf<T>[] = [];
  for (const b of events) {
    if (b.family === 'event' && b.event.type === type) out.push(b.event as EventOf<T>);
  }
  return out;
}

export function textDeltas(events: readonly FrameBody[]): EventOf<'text_delta'>[] {
  return eventOf(events, 'text_delta');
}

export function texts(events: readonly FrameBody[]): string[] {
  return textDeltas(events).map((e) => e.text);
}

export function toolCalls(events: readonly FrameBody[]): EventOf<'tool_call'>[] {
  return eventOf(events, 'tool_call');
}

export function approvalRequests(events: readonly FrameBody[]): EventOf<'approval_request'>[] {
  return eventOf(events, 'approval_request');
}

export function toolResults(events: readonly FrameBody[]): EventOf<'tool_result'>[] {
  return eventOf(events, 'tool_result');
}

/** todo_write 自抛的 todo_event 帧 */
export function todoEvents(events: readonly FrameBody[]): EventOf<'todo_event'>[] {
  return eventOf(events, 'todo_event');
}

export function endOf(events: readonly FrameBody[]): TransitionOf<'end'> | undefined {
  for (const b of events) {
    if (b.family === 'transition' && b.transition.to === 'end') return b.transition;
  }
  return undefined;
}

export function hasEnd(events: readonly FrameBody[]): boolean {
  return endOf(events) !== undefined;
}

export function endReason(events: readonly FrameBody[]): TransitionOf<'end'>['reason'] | undefined {
  return endOf(events)?.reason;
}

export function fatalOf(
  events: readonly FrameBody[]
): { message: string; code: string } | undefined {
  for (const b of events) {
    if (b.family === 'fatal') return b.fatal;
  }
  return undefined;
}

/** 本次流中是否发出了压缩信号（compress 转移） */
export function hasCompress(events: readonly FrameBody[]): boolean {
  return events.some((b) => b.family === 'transition' && b.transition.to === 'compress');
}

// ---- 依赖 mock ----

export interface HarnessMocks {
  llm: {
    completeStream: (
      params: any,
      model: string,
      signal?: AbortSignal
    ) => AsyncIterable<LLMStreamPart>;
    modelInfo: { maxTokens: number };
  };
  state?: Partial<SessionStoreState>;
  hooks?: {
    emit: (point: string, payload: any) => Effect.Effect<void>;
    emitDecision: (point: string, payload: any) => Effect.Effect<any>;
  };
  executor?: {
    executeBatch: (
      calls: any[],
      ctx?: any,
      deps?: { sink: any; todo: any }
    ) => Effect.Effect<any[]>;
    prepareBatch?: (
      calls: readonly any[],
      ctx: any,
      lookup: any
    ) => Effect.Effect<any>;
  };
  todo?: Map<string, Array<{ step: string; status: string }>>;
  memorySnapshot?: string;
  /** 可选：覆盖 ContextService.getHistory 的返回（默认一条 user 消息）。 */
  contextAssemble?: () => Promise<Array<{ role: string; content: string }>>;
  /** 可选：模拟压缩触发（默认 false）——为 true 时 getHistory 经 sink 发 compress/executing 帧。 */
  contextWillCompact?: () => Promise<boolean>;
  /** 可选：覆盖 SessionService 的个别方法（默认实现见 makeAgentLayer）。 */
  session?: Partial<{
    load: (locator: SessionLocator) => any;
    create: (cwd: string, opts: any, extra?: any) => any;
    materializeInput: (state: any, input: any) => any;
    resolveAssets: (cwd: string, assets: readonly string[]) => any;
    recordUser: (state: any, content: any) => any;
    recordSystem: (state: any, content: any) => any;
    recordAssistant: (state: any, content: any, toolCalls: any[], usage?: any) => any;
    recordToolResult: (state: any, name: string, id: string, output: string) => any;
    setPermissionMode: (locator: SessionLocator, mode: any) => any;
    setActiveProfile: (cwd: string, sid: string, profile: any) => any;
  }>;
  /** 可选：用真实 SessionLayer 替换默认 mock，用于需要真实落盘的端到端用例。 */
  sessionLayer?: Layer.Layer<SessionService>;
  /** 可选：用真实 SkillLayer 替换默认空实现，用于需要真实读取 skill 文件的端到端用例。 */
  skillLayer?: Layer.Layer<SkillService>;
}

export function makeState(partial: Partial<SessionStoreState> = {}): SessionStoreState {
  return {
    sessionId: 'test-sid',
    cwd: '/tmp',
    createdAt: new Date().toISOString(),
    model: 'test-model',
    title: 'test',

    permissionMode: 'askBeforeExec',
    currentTurnId: 1,
    memorySnapshot: '',
    usage: undefined,
    ...partial,
  } as SessionStoreState;
}

export function makeHarnessMocks(overrides: Partial<HarnessMocks> = {}): HarnessMocks {
  const llm =
    overrides.llm ??
    ({
      completeStream: () => llmStream(),
      modelInfo: { maxTokens: 1000 },
    } as any);
  const todo = overrides.todo ?? new Map<string, Array<{ step: string; status: string }>>();
  const hooks = overrides.hooks ?? {
    emit: () => Effect.succeed(undefined),
    emitDecision: () => Effect.succeed(null),
  };
  return {
    llm,
    state: overrides.state,
    hooks,
    executor: overrides.executor,
    todo,
    memorySnapshot: overrides.memorySnapshot ?? '',
    session: overrides.session,
  };
}

export interface RunAgentOptions {
  input?: IncomingPart[];
  sessionId?: string;
  cwd?: string;
  signal?: AbortSignal;
  permissionMode?: string;
  model?: string;
  /** 随请求下发的显式 @ skill；缺省时 agent 不应产生任何 skill 提示块。 */
  skills?: ReadonlyArray<{ name: string; path: string }>;
}

export function makeAgentLayer(mocks: HarnessMocks): Layer.Layer<any> {
  const state = makeState(mocks.state);
  const store = mocks.todo ?? new Map<string, Array<{ step: string; status: string }>>();
  const hooks = mocks.hooks ?? {
    emit: () => Effect.succeed(undefined),
    emitDecision: () => Effect.succeed(null),
  };
  const batch =
    mocks.executor?.executeBatch ??
    ((calls: any[], _ctx?: any, _deps?: { sink: any; todo: any }) =>
      Effect.succeed(
        calls.map((c: any) => ({
          status: 'ok' as const,
          id: c.id,
          name: c.name,
          output: '',
        }))
      ));
  const testSandboxPolicy = (projectPath: string, sessionId: string) => ({
    mode: 'unrestricted' as const,
    workspaceRoot: projectPath,
    additionalWritableRoots: [],
    network: { mode: 'unrestricted' as const, hosts: [], ports: [] },
    sessionId,
    enforcement: 'disabled' as const,
    fingerprint: 'test',
  });
  const makeExecutor = (deps: { sink: any; todo: any }) =>
    ({
      prepare: (opts: any = {}) =>
        Effect.sync(() => {
          const mcpTools = Array.isArray(opts) ? opts : (opts?.mcpTools ?? []);
          const { tools, lookup } = createToolCatalog(ALL_BUILTIN_TOOLS, mcpTools, {
            allowedTools: Array.isArray(opts) ? undefined : opts?.allowedTools,
            deferUnactivated: Array.isArray(opts) ? false : opts?.deferUnactivated,
          });
          return { tools, lookup };
        }),
      prepareBatch:
        mocks.executor?.prepareBatch ??
        (({ toolCalls: calls, context: ctx, toolLookup: lookup }: any) =>
          Effect.sync(() => {
            const prepared: any[] = [];
            for (const call of calls) {
              const runner = lookup(call.name) ?? {
                name: call.name,
                concurrencySafe: true,
                approval: { action: 'other' },
                describeOperation: () => ({ action: 'other' }),
                parse: (args: unknown) => args ?? {},
              };
              const parsedArgs = runner.parse(call.arguments ?? {});
              prepared.push({
                call,
                runner,
                parsedArgs,
                argsHash: 'test',
                operation: runner.describeOperation(parsedArgs),
                sandboxPolicy: testSandboxPolicy(ctx.session.cwd, ctx.session.sessionId || 'test'),
              });
            }
            return { prepared, denied: [], escalations: [] };
          })),
      executeBatch: ({ toolCalls: calls, context: ctx }: any) =>
        batch(
          calls.map((call: any) =>
            'call' in call ? { ...call.call, arguments: call.parsedArgs } : call
          ),
          ctx,
          deps
        ),
    }) as any;

  const session: Record<string, any> = {
    load: (locator: SessionLocator) => Effect.succeed({ ...state, sessionId: locator.sessionId }),
    create: (cmd: any) =>
      Effect.succeed({
        ...state,
        cwd: cmd.cwd,
        model: cmd.model,
        permissionMode: cmd.permissionMode,
        ...cmd.lineage,
        ...cmd.subagent,
        sessionId: 'created-sid',
      }),
    materializeInput: (_state: any, input: any[]) =>
      Effect.succeed(
        input.map((p: any) =>
          p.type === 'text'
            ? { type: 'text' as const, text: p.text }
            : {
                type: 'media' as const,
                asset: 'a'.repeat(32) + '.png',
                mimeType: p.declaredMimeType ?? 'image/png',
                bytes: p.bytes?.length ?? 0,
                ...(p.filename ? { filename: p.filename } : {}),
              }
        )
      ),
    resolveAssets: () => Effect.succeed(new Map()),
    recordUser: () => Effect.succeed({ turnId: 1 }),
    recordUserInput: () => Effect.succeed({ turnId: 1 }),
    recordSystem: () => Effect.succeed({}),
    recordAssistant: () => Effect.succeed({}),
    recordToolResult: () => Effect.succeed({}),
    setPermissionMode: () => Effect.void,
    setActiveProfile: () => Effect.void,
    ...(mocks.session ?? {}),
  };

  const skills = {
    getAll: () => Effect.succeed([]),
    readContent: () => Effect.succeed(''),
  };
  // 压缩帧由 context 自己经 sink 发出（agent 不再参与），mock 同样遵守这个归属
  const ContextMockLayer = Layer.effect(
    ContextService,
    Effect.gen(function* () {
      const sink = yield* EventSinkService;
      return {
        getHistory: ({ session: ref }: { session: SessionRef; model: string }) =>
          Effect.gen(function* () {
            const shouldCompact = mocks.contextWillCompact
              ? yield* Effect.promise(mocks.contextWillCompact)
              : false;
            if (shouldCompact) {
              yield* sink.emit(ref.sessionId, {
                family: 'transition',
                transition: { to: 'compress' },
              });
              yield* sink.emit(ref.sessionId, {
                family: 'transition',
                transition: { to: 'executing' },
              });
            }
            return mocks.contextAssemble
              ? yield* Effect.promise(mocks.contextAssemble)
              : [{ role: 'user' as const, content: 'hi' }];
          }),
        absorb: () => Effect.void,
        compact: () => Effect.succeed({ didCompress: false, released: 0, promptEstimate: 0 }),
        dispose: () => Effect.void,
      } as any;
    })
  ).pipe(Layer.provide(EventSinkLayer));
  const memory = {
    loadMemoryForPrompt: () => Effect.succeed(mocks.memorySnapshot ?? ''),
    flushSessionToMemory: () => Effect.succeed({ written: false, bytes: 0 }),
  };

  const mcpLayer = Layer.succeed(McpService, {
    syncConnections: () => Effect.void,
    listProjectMcpTools: () => Effect.succeed([]),
  } as any);

  // 状态帧由 turn 投递 ⇒ turn 要 sink；无环：turn → sink
  const TurnWithDeps = TurnRegistryLayer.pipe(Layer.provide(EventSinkLayer));

  const TodoMockLayer = Layer.succeed(TodoService, {
    read: (sid: string) => store.get(sid) ?? [],
    write: (sid: string, items: any[]) => {
      store.set(sid, items);
    },
    dispose: (sid: string) =>
      Effect.sync(() => {
        store.delete(sid);
      }),
  } as any);

  const ToolExecutorMockLayer = Layer.effect(
    ToolExecutorService,
    Effect.gen(function* () {
      const sink = yield* EventSinkService;
      const todo = yield* TodoService;
      return makeExecutor({ sink, todo });
    })
  ).pipe(Layer.provide(Layer.mergeAll(EventSinkLayer, TodoMockLayer)));

  const services = Layer.mergeAll(
    mocks.sessionLayer ?? Layer.succeed(SessionService, session as any),
    ToolExecutorMockLayer,
    Layer.succeed(CheckpointService, {
      ensureBaseline: () => Effect.void,
    } as any),
    Layer.succeed(ApprovalService, {
      evaluate: () => Effect.succeed({ type: 'allow', source: 'test' }),
      evaluateBatch: (requests: readonly unknown[]) =>
        Effect.succeed(requests.map(() => ({ type: 'allow' as const, source: 'test' }))),
      evaluateEscalation: () => Effect.succeed({ type: 'allow', source: 'test' }),
      evaluateEscalationBatch: (requests: readonly unknown[]) =>
        Effect.succeed(requests.map(() => ({ type: 'allow' as const, source: 'test' }))),
    } as any),
    mocks.skillLayer ?? Layer.succeed(SkillService, skills as any),
    ContextMockLayer,
    EventSinkLayer,
    TurnWithDeps,
    MailboxLayer,
    Layer.succeed(MemoryService, memory as any),
    Layer.succeed(LLMService, {
      complete: () => Effect.fail(new Error('complete not implemented in harness')),
      completeStream: (req: any) =>
        mocks.llm.completeStream(req, req.model, req.signal),
    } as any),
    Layer.succeed(RulesService, {
      getAllRules: () => Effect.succeed(''),
      evictProjectRules: () => Effect.void,
    } as any),
    // todo_write / todo_read 工具消费同一个 TodoService
    TodoMockLayer,
    // agent 与 dispatch_agent 工具消费同一个 HookService
    Layer.succeed(HookService, {
      emit: hooks.emit,
      emitDecision: hooks.emitDecision,
      reloadUserHooks: () => Effect.void,
    } as any),
    mcpLayer,
    Layer.succeed(SubagentRunnerService, {} as any)
  );
  return services;
}

function tick(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

// 模拟真实 LLM 延迟：每个部件后让出宏任务，避免 producer fiber 在微任务队列中
// 一口气跑完导致队列事件被丢弃。
function paceLlm(llm: any): any {
  const completeStream = llm.completeStream.bind(llm);
  llm.completeStream = (params: any, model: string, signal?: AbortSignal) => {
    const raw = completeStream(params, model, signal) as AsyncIterable<LLMStreamPart>;
    return (async function* () {
      for await (const part of raw) {
        yield part;
        await tick();
      }
    })();
  };
  return llm;
}

export async function runAgentTurn(
  mocks: HarnessMocks,
  opts: RunAgentOptions = {}
): Promise<{ events: FrameBody[]; sessionId: string }> {
  const llm = paceLlm(mocks.llm);
  const services = makeAgentLayer({ ...mocks, llm });
  const appLayer = Layer.mergeAll(services, AgentLayer.pipe(Layer.provide(services))) as any;
  const program = Effect.gen(function* () {
    const agent = yield* AgentService;
    const runOpts: any = { cwd: opts.cwd ?? '/tmp', model: opts.model ?? 'test-model' };
    if (opts.sessionId) runOpts.sessionId = opts.sessionId;
    if (opts.signal) runOpts.signal = opts.signal;
    if (opts.permissionMode) runOpts.permissionMode = opts.permissionMode;
    if (opts.skills) runOpts.skills = opts.skills;
    return yield* agent.runTurn(opts.input ?? incomingText('test'), runOpts);
  });
  let runRes: { kind: 'turn'; stream: AsyncGenerator<FrameBody>; sessionId: string };
  try {
    const result = (await Effect.runPromise(
      Effect.provide(program, appLayer) as any
    )) as
      | { kind: 'turn'; stream: AsyncGenerator<FrameBody>; sessionId: string }
      | { kind: 'queued'; sessionId: string; turnId: number };
    if (result.kind === 'queued') {
      throw new Error(`harness: runTurn unexpectedly returned queued (turnId ${result.turnId})`);
    }
    runRes = result;
  } catch (err) {
    console.error('HARNESS-RUN-ERROR', err);
    throw err;
  }
  const { stream, sessionId } = runRes;
  const events: FrameBody[] = [];
  try {
    for await (const e of stream) events.push(e);
  } catch (err) {
    console.error('HARNESS-STREAM-ERROR', err);
    throw err;
  }
  return { events, sessionId };
}

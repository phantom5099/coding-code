import { describe, it, expect } from 'vitest';
import { Effect, Either, Layer } from 'effect';
import { SessionService } from '@codingcode/session';
import { SessionLayer } from '@codingcode/session';
import { MailboxService } from '@codingcode/mailbox';
import { HookService } from '@codingcode/hook';
import { TurnRegistryService } from '@codingcode/turn';
import {
  SubagentRunRegistryService,
  createResumeAgentTool,
  createSendMessageTool,
  createInterruptAgentTool,
  createListAgentsTool,
} from '@codingcode/subagent';
import { SUBAGENT_MESSAGE_PREFIX } from '@codingcode/session';
import { computePaths } from '@codingcode/session';
import { readHistory } from '@codingcode/session/file-ops';
import { listModels } from '@codingcode/model';
import type { SessionStoreState } from '@codingcode/session';
import type { ToolExecCtx } from '@codingcode/tool';
import { useTempProjectBase } from '../../../helpers/project-base.js';
import { testSandboxPolicy } from '../../../helpers/sandbox.js';

useTempProjectBase('codingcode-test-lifecycle-tools-');

const PARENT = 'parent-1';
const OTHER_PARENT = 'parent-2';
const CHILD_MODEL = 'child-model';

let seq = 0;
const freshCwd = () => `/tmp/cc-lifecycle-${++seq}`;

function runTool<T>(eff: Effect.Effect<T, any, any>, layer: Layer.Layer<any>): Promise<T> {
  return Effect.runPromise(eff.pipe(Effect.provide(layer)) as any);
}

/** 跑出 Either：Left 携带 AgentError，用 left.code 断言失败原因 */
function attempt<T>(eff: Effect.Effect<T, any, any>, layer: Layer.Layer<any>) {
  return runTool(Effect.either(eff), layer);
}

function codeOf<T>(r: Either.Either<T, { code?: string }>): string {
  return r._tag === 'Left' ? (r.left.code ?? '(no code)') : 'ok';
}

/**
 * 在磁盘上真实建出一个会话。
 * parentChain 是该会话自己的祖先链（由近及远），决定转录落点：
 * 有链 → sessions/<链末位>/subagents/；无链 → sessions/<直接父>/subagents/。
 */
function createSession(
  cwd: string,
  parentSessionId: string | undefined,
  overrides: {
    model?: string;
    agentName?: string;
    description?: string;
    parentChain?: string[];
  } = {}
): Promise<SessionStoreState> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* SessionService;
      return yield* svc.create({
        cwd,
        model: overrides.model ?? CHILD_MODEL,
        permissionMode: 'askBeforeExec',
        ...(parentSessionId || overrides.parentChain
          ? {
              lineage: {
                ...(parentSessionId ? { parentSessionId } : {}),
                ...(overrides.parentChain ? { parentChain: overrides.parentChain } : {}),
              },
            }
          : {}),
        ...(overrides.agentName || overrides.description
          ? {
              subagent: {
                ...(overrides.agentName ? { agentName: overrides.agentName } : {}),
                ...(overrides.description ? { description: overrides.description } : {}),
              },
            }
          : {}),
      });
    }).pipe(Effect.provide(SessionLayer)) as any
  ) as Promise<SessionStoreState>;
}

function ctx(
  cwd: string,
  over: { sessionId?: string; parentChain?: readonly string[]; agentName?: string } = {}
): ToolExecCtx {
  const parentChain = over.parentChain ?? [];
  return {
    session: {
      cwd,
      sessionId: over.sessionId ?? PARENT,
      parentSessionId: parentChain[0],
      parentChain,
    },
    ...(over.agentName ? { agentName: over.agentName } : {}),
    sandboxPolicy: testSandboxPolicy(cwd),
    model: 'parent-model',
  };
}

const hooksLayer = (deny = false) =>
  Layer.succeed(HookService, {
    emit: () => Effect.void,
    emitDecision: () => Effect.succeed(deny ? { decision: 'deny', reason: 'nope' } : null),
    reloadUserHooks: () => Effect.void,
  } as any);

function registryLayer() {
  const calls: any[] = [];
  const layer = Layer.succeed(SubagentRunRegistryService, {
    spawn: (opts: any) => {
      calls.push(opts);
      return Effect.succeed({
        sessionId: opts.resumeSessionId ?? 'new-child',
        agentName: opts.agentName,
      });
    },
  } as any);
  return { calls, layer };
}

function mailboxLayer() {
  const items: any[] = [];
  const layer = Layer.succeed(MailboxService, {
    offer: (cmd: { recipientSessionId: string; item: any }) => {
      items.push(cmd.item);
      return Effect.void;
    },
    drain: () => Effect.succeed([]),
    dispose: () => Effect.void,
  } as any);
  return { items, layer };
}

interface ChildRecord {
  sessionId: string;
  agentName?: string;
  description?: string;
  state: string;
  turnId: number;
}

/** 行为与真实 TurnRegistry 一致：只有 running 且已 arm 的记录才能被停 */
function turnLayer(children: ChildRecord[]) {
  const interrupted: string[] = [];
  const layer = Layer.succeed(TurnRegistryService, {
    listChildren: () => Effect.succeed(children),
    interrupt: (sessionId: string) => {
      interrupted.push(sessionId);
      const rec = children.find((c) => c.sessionId === sessionId);
      return Effect.succeed(
        rec && rec.state === 'running' ? ('stopped' as const) : ('not-running' as const)
      );
    },
  } as any);
  return { interrupted, layer };
}

const resumeAgentTool = {
  execute: (args: Parameters<ReturnType<typeof createResumeAgentTool>['execute']>[0], c?: ToolExecCtx) =>
    Effect.gen(function* () {
      const hooks = yield* HookService;
      const subagents = yield* SubagentRunRegistryService;
      return yield* createResumeAgentTool({ hooks, subagents }).execute(args, c);
    }),
};

const sendMessageTool = {
  execute: (args: Parameters<ReturnType<typeof createSendMessageTool>['execute']>[0], c?: ToolExecCtx) =>
    Effect.gen(function* () {
      const mailbox = yield* MailboxService;
      const session = yield* SessionService;
      return yield* createSendMessageTool({ mailbox, session }).execute(args, c);
    }),
};

const interruptAgentTool = {
  execute: (args: Parameters<ReturnType<typeof createInterruptAgentTool>['execute']>[0], c?: ToolExecCtx) =>
    Effect.gen(function* () {
      const turn = yield* TurnRegistryService;
      return yield* createInterruptAgentTool(turn).execute(args, c);
    }),
};

const listAgentsTool = {
  execute: (args: Parameters<ReturnType<typeof createListAgentsTool>['execute']>[0], c?: ToolExecCtx) =>
    Effect.gen(function* () {
      const turn = yield* TurnRegistryService;
      return yield* createListAgentsTool(turn).execute(args, c);
    }),
};

// ---------------------------------------------------------------- resume_agent

describe('resume_agent', () => {
  it('unknown / 兄弟 / 根会话 id 一律拒绝（路径布局天然排除）', async () => {
    const cwd = freshCwd();
    const sibling = await createSession(cwd, OTHER_PARENT);
    const root = await createSession(cwd, undefined);
    const { layer } = registryLayer();
    const layers = Layer.merge(hooksLayer(), layer);

    const resume = (sessionId: string) =>
      attempt(resumeAgentTool.execute({ sessionId, prompt: 'go' }, ctx(cwd)), layers).then(codeOf);

    expect(await resume('nope')).toBe('INVALID_INPUT');
    expect(await resume(sibling.sessionId)).toBe('INVALID_INPUT');
    expect(await resume(root.sessionId)).toBe('INVALID_INPUT');
  });

  it('成功续跑：复用同一会话、带上祖先链、模型取会话头落盘值', async () => {
    const cwd = freshCwd();
    const child = await createSession(cwd, PARENT, { agentName: 'reviewer' });
    const { calls, layer } = registryLayer();

    const output = await runTool(
      resumeAgentTool.execute({ sessionId: child.sessionId, prompt: 'keep going' }, ctx(cwd)),
      Layer.merge(hooksLayer(), layer)
    );

    expect(output).toBe(`resumed reviewer (${child.sessionId})`);
    expect(calls).toHaveLength(1);
    expect(calls[0].resumeSessionId).toBe(child.sessionId);
    expect(calls[0].agentName).toBe('reviewer');
    expect(calls[0].model).toBe(CHILD_MODEL);
    expect(calls[0].parent).toEqual({
      cwd,
      sessionId: PARENT,
      parentSessionId: undefined,
      parentChain: [],
    });
    // 续跑不重述 systemPrompt，也不重发 description
    expect(calls[0].systemPrompt).toBeUndefined();
    expect(calls[0].description).toBeUndefined();
  });

  it('祖先链跨两代仍然完整：深层子智能体续跑时传递父定位器与祖先链', async () => {
    const cwd = freshCwd();
    // 该会话由 PARENT 派发，PARENT 自身链条为 [mid-1, root-1]，
    // 故它的转录挂在链末位 root-1 名下
    const child = await createSession(cwd, PARENT, {
      parentChain: [PARENT, 'mid-1', 'root-1'],
    });
    const { calls, layer } = registryLayer();

    await runTool(
      resumeAgentTool.execute(
        { sessionId: child.sessionId, prompt: 'go' },
        ctx(cwd, { sessionId: PARENT, parentChain: ['mid-1', 'root-1'] })
      ),
      Layer.merge(hooksLayer(), layer)
    );

    expect(calls[0].parent).toEqual({
      cwd,
      sessionId: PARENT,
      parentSessionId: 'mid-1',
      parentChain: ['mid-1', 'root-1'],
    });
  });

  it('模型参数可覆盖；未登记的名字回落会话头', async () => {
    const cwd = freshCwd();
    const child = await createSession(cwd, PARENT);
    const { calls, layer } = registryLayer();
    const layers = Layer.merge(hooksLayer(), layer);

    await runTool(
      resumeAgentTool.execute(
        { sessionId: child.sessionId, prompt: 'go', model: 'definitely-not-a-model' },
        ctx(cwd)
      ),
      layers
    );
    expect(calls[0].model).toBe(CHILD_MODEL);

    const known = listModels()
      .map((m) => m.model)
      .find((m) => m !== CHILD_MODEL);
    expect(known).toBeDefined();
    await runTool(
      resumeAgentTool.execute(
        { sessionId: child.sessionId, prompt: 'go', model: known! },
        ctx(cwd)
      ),
      layers
    );
    expect(calls[1].model).toBe(known);
  });

  it('hook deny → 不派发', async () => {
    const cwd = freshCwd();
    const child = await createSession(cwd, PARENT);
    const { calls, layer } = registryLayer();

    const code = await attempt(
      resumeAgentTool.execute({ sessionId: child.sessionId, prompt: 'go' }, ctx(cwd)),
      Layer.merge(hooksLayer(true), layer)
    ).then(codeOf);

    expect(code).toBe('TOOL_NOT_ALLOWED');
    expect(calls).toHaveLength(0);
  });

  it('缺少 sandbox 身份 → SANDBOX_POLICY_DENIED', async () => {
    const { layer } = registryLayer();
    const code = await attempt(
      resumeAgentTool.execute({ sessionId: 'x', prompt: 'go' }, { model: 'm' } as any),
      Layer.merge(hooksLayer(), layer)
    ).then(codeOf);
    expect(code).toBe('SANDBOX_POLICY_DENIED');
  });
});

// --------------------------------------------------------------- send_message

describe('send_message', () => {
  const deliver = (cwd: string, args: any, context: ToolExecCtx) => {
    const { items, layer } = mailboxLayer();
    return attempt(sendMessageTool.execute(args, context), Layer.merge(layer, SessionLayer)).then(
      (r) => ({ r, items })
    );
  };

  it('主智能体发出：归属行为「当前主智能体」格式（链条为空）', async () => {
    const cwd = freshCwd();
    const child = await createSession(cwd, PARENT);
    const { r, items } = await deliver(
      cwd,
      { sessionId: child.sessionId, message: 'please hurry' },
      ctx(cwd, { parentChain: [] })
    );

    expect(codeOf(r)).toBe('ok');
    const item = items[0]!;
    expect(item.type).toBe('subagent_message');
    expect(item.sessionId).toBe(PARENT);
    const [prefix, from, body] = item.content.split('\n');
    expect(prefix).toBe(SUBAGENT_MESSAGE_PREFIX);
    expect(from).toBe(`以下是来自于当前主智能体（id：${PARENT}）的信息`);
    expect(body).toBe('please hurry');
  });

  it('子智能体发出：归属行为「（agentname）智能体（id：…）」格式', async () => {
    const cwd = freshCwd();
    // 发送方 PARENT 自身链条为 [root-1]，它派发的子会话转录挂在 root-1 名下
    const child = await createSession(cwd, PARENT, { parentChain: [PARENT, 'root-1'] });
    const { r, items } = await deliver(
      cwd,
      { sessionId: child.sessionId, message: 'status?' },
      ctx(cwd, { parentChain: ['root-1'], agentName: 'worker' })
    );

    expect(codeOf(r)).toBe('ok');
    expect(items[0]!.content.split('\n')[1]).toBe(
      `以下是来自于（worker）智能体（id：${PARENT}）的信息`
    );
  });

  it('链条上的祖先：按链推出各自转录位置并落盘', async () => {
    const cwd = freshCwd();
    const root = await createSession(cwd, undefined);
    const mid = await createSession(cwd, root.sessionId, { parentChain: [root.sessionId] });
    const context = ctx(cwd, {
      sessionId: 'grandchild-1',
      parentChain: [mid.sessionId, root.sessionId],
    });

    const targets = [
      {
        id: mid.sessionId,
        path: computePaths(mid).transcriptPath,
      },
      { id: root.sessionId, path: computePaths(root).transcriptPath },
    ];

    for (const { id, path } of targets) {
      const { r, items } = await deliver(cwd, { sessionId: id, message: 'hi' }, context);
      expect(codeOf(r), id).toBe('ok');
      const events = readHistory(path);
      expect(events[events.length - 1], id).toEqual(items[0]);
    }
  });

  it('直接子会话：路径存在即投递，且来信先落进收件人转录', async () => {
    const cwd = freshCwd();
    const child = await createSession(cwd, PARENT);
    const { r, items } = await deliver(
      cwd,
      { sessionId: child.sessionId, message: 'hi' },
      ctx(cwd)
    );
    expect(codeOf(r)).toBe('ok');

    // 收件人此刻不在线：消息已经在盘上，下次重建上下文就能读到
    const events = readHistory(computePaths(child).transcriptPath);
    const last = events[events.length - 1]!;
    expect(last.type).toBe('subagent_message');
    expect(last).toEqual(items[0]);
  });

  it('兄弟会话 / 其它父会话的子会话 / 陌生 id 一律拒绝', async () => {
    const cwd = freshCwd();
    const sibling = await createSession(cwd, OTHER_PARENT);
    const stranger = await createSession(cwd, 'parent-9');

    for (const target of [sibling.sessionId, stranger.sessionId, 'nobody']) {
      const { r, items } = await deliver(cwd, { sessionId: target, message: 'hi' }, ctx(cwd));
      expect(codeOf(r), target).toBe('INVALID_INPUT');
      expect(items).toHaveLength(0);
    }
  });

  it('缺少 sandbox 身份 → SANDBOX_POLICY_DENIED', async () => {
    const { r } = await deliver(freshCwd(), { sessionId: 'x', message: 'hi' }, {
      model: 'm',
    } as any);
    expect(codeOf(r)).toBe('SANDBOX_POLICY_DENIED');
  });
});

// ------------------------------------------------------------ interrupt_agent

describe('interrupt_agent', () => {
  it('在册 running → interrupted', async () => {
    const { interrupted, layer } = turnLayer([
      { sessionId: 'c1', agentName: 'worker', state: 'running', turnId: 1 },
    ]);
    const out = await runTool(
      interruptAgentTool.execute({ sessionId: 'c1' }, ctx(freshCwd())),
      layer
    );
    expect(out).toBe('interrupted c1');
    expect(interrupted).toEqual(['c1']);
  });

  it('不在册 → 统一 not running 文案，且不调用 interrupt（不读磁盘）', async () => {
    const { interrupted, layer } = turnLayer([]);
    const out = await runTool(
      interruptAgentTool.execute({ sessionId: 'gone' }, ctx(freshCwd())),
      layer
    );
    expect(out).toBe('gone is not running');
    expect(interrupted).toEqual([]);
  });

  it('记录在册但已终态 → not running 文案', async () => {
    const { layer } = turnLayer([
      { sessionId: 'c1', agentName: 'worker', state: 'complete', turnId: 1 },
    ]);
    const out = await runTool(
      interruptAgentTool.execute({ sessionId: 'c1' }, ctx(freshCwd())),
      layer
    );
    expect(out).toBe('c1 is not running');
  });

  it('缺会话身份 → CONFIG_MISSING', async () => {
    const { layer } = turnLayer([]);
    const code = await attempt(
      interruptAgentTool.execute({ sessionId: 'x' }, { model: 'm' } as any),
      layer
    ).then(codeOf);
    expect(code).toBe('CONFIG_MISSING');
  });
});

// ---------------------------------------------------------------- list_agents

describe('list_agents', () => {
  it('无子智能体 → 明确提示', async () => {
    const { layer } = turnLayer([]);
    const out = await runTool(listAgentsTool.execute({}, ctx(freshCwd())), layer);
    expect(out).toBe('no subagents for this session');
  });

  it('每行含名称、sessionId、状态、回合与用途描述', async () => {
    const { layer } = turnLayer([
      {
        sessionId: 'c1',
        agentName: 'worker',
        description: 'writes docs',
        state: 'running',
        turnId: 3,
      },
      { sessionId: 'c2', agentName: 'scout', state: 'complete', turnId: 1 },
    ]);
    const out = (await runTool(listAgentsTool.execute({}, ctx(freshCwd())), layer)) as string;
    const lines = out.split('\n');

    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('- worker (c1) — running, turn 3: writes docs');
    expect(lines[1]).toBe('- scout (c2) — complete, turn 1: (no description)');
  });

  it('缺会话身份 → CONFIG_MISSING', async () => {
    const { layer } = turnLayer([]);
    const code = await attempt(listAgentsTool.execute({}, { model: 'm' } as any), layer).then(
      codeOf
    );
    expect(code).toBe('CONFIG_MISSING');
  });
});

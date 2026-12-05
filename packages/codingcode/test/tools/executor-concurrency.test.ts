import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Duration, Effect, Layer } from 'effect';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ToolExecutorLayer, ToolExecutorService, createToolCatalog, makeToolRegistryLayer } from '@codingcode/tool';
import { HookService } from '@codingcode/hook';
import { TodoService } from '@codingcode/todo';
import { McpService } from '@codingcode/mcp';
import { SubagentRunRegistryService, SubagentRunnerService } from '@codingcode/subagent';
import { ALL_BUILTIN_TOOLS, createStubBuiltinTools } from '../helpers/builtin-tools.js';
import type { ToolCall } from '@codingcode/model';
import type { TodoItem } from '@codingcode/todo';
import type { ToolResult } from '@codingcode/tool';
import type { McpToolSpec } from '@codingcode/mcp';
import type { HookPoint } from '@codingcode/hook';
import type { FrameBody } from '@codingcode/sink';

// 桩 hook 在工具执行窗口内 sleep，把窗口拉宽到足以用「区间是否相交」判定并发/串行
const WINDOW_MS = 150;

interface Interval {
  name: string;
  callId: string;
  start: number;
  end: number;
}

interface Harness {
  intervals: Interval[];
  hookPoints: string[];
  todoStore: Map<string, TodoItem[]>;
  onAfter?: (toolName: string, afterIndex: number) => void;
  clear: () => void;
  layers: Layer.Layer<any>;
}

function makeHarness(): Harness {
  const h: Harness = {
    intervals: [],
    hookPoints: [],
    todoStore: new Map(),
    clear: () => {
      h.intervals.length = 0;
      h.hookPoints.length = 0;
      h.onAfter = undefined;
    },
    layers: undefined as unknown as Layer.Layer<any>,
  };

  const starts = new Map<string, number>();
  let afterIndex = 0;

  const hooks = {
    emit: (point: HookPoint, payload: Record<string, unknown>) =>
      Effect.gen(function* () {
        h.hookPoints.push(point);
        const callId = String(payload.callId ?? '');
        const toolName = String(payload.toolName ?? '');
        if (point === 'tool.execute.before') {
          starts.set(callId, Date.now());
          yield* Effect.sleep(Duration.millis(WINDOW_MS));
        } else if (point === 'tool.execute.after') {
          h.intervals.push({
            name: toolName,
            callId,
            start: starts.get(callId) ?? Date.now(),
            end: Date.now(),
          });
          h.onAfter?.(toolName, afterIndex++);
        }
      }),
    emitDecision: () => Effect.succeed(null),
    reloadUserHooks: () => Effect.succeed(undefined),
  };

  const todo = {
    read: (sessionId: string) => h.todoStore.get(sessionId) ?? [],
    write: (sessionId: string, plan: TodoItem[]) => {
      h.todoStore.set(sessionId, plan);
    },
    dispose: () => Effect.sync(() => {}),
  };

  const mcp = {
    syncConnections: () => Effect.succeed(undefined),
    listProjectMcpTools: () => [],
    status: () => Effect.succeed([]),
  };

  const runner = {
    runSubagent: () => Effect.succeed({ stream: makeSubagentStream(200), sessionId: 'child-1' }),
  };

  // spawn_agent 直接解析 SubagentRunRegistryService，这里只提供最小桩
  const registry = {
    spawn: () => Effect.succeed({ sessionId: 'child-1', agentName: 'build' }),
    wait: () => Effect.succeed('completed'),
  };

  h.layers = Layer.mergeAll(
    Layer.succeed(HookService, hooks as any),
    makeToolRegistryLayer(
      createStubBuiltinTools({
        hooks: hooks as any,
        todo: todo as any,
        mcp: mcp as any,
        subagents: registry as any,
      })
    ),
    Layer.succeed(TodoService, todo as any),
    Layer.succeed(McpService, mcp as any),
    Layer.succeed(SubagentRunnerService, runner as any),
    Layer.succeed(SubagentRunRegistryService, registry as any)
  );
  return h;
}

function makeSubagentStream(delayMs: number): AsyncGenerator<FrameBody> {
  return (async function* () {
    await new Promise((r) => setTimeout(r, delayMs));
    yield { family: 'event', event: { type: 'text_delta', text: 'child-done' } };
    yield { family: 'transition', transition: { to: 'end', reason: 'done' } };
  })();
}

function tc(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, name, arguments: args };
}

function runBatch(
  calls: ToolCall[],
  ctx: {
    projectPath: string;
    sessionId?: string;
    signal?: AbortSignal;
    model: string;
  },
  h: Harness,
  mcpSpecs: McpToolSpec[] = []
): Promise<ToolResult[]> {
  const program = Effect.gen(function* () {
    const exec = yield* ToolExecutorService;
    const catalog = yield* exec.prepare({ mcpTools: mcpSpecs });
    const batchCtx = {
      session: { cwd: ctx.projectPath, sessionId: ctx.sessionId ?? '', currentTurnId: 1 },
      signal: ctx.signal,
      permissionMode: 'unrestricted' as const,
      model: ctx.model,
    };
    const prepared = yield* exec.prepareBatch({
      toolCalls: calls,
      context: batchCtx,
      toolLookup: catalog.lookup,
    });
    if (prepared.denied.length > 0) return prepared.denied;
    return yield* exec.executeBatch({
      toolCalls: prepared.prepared,
      context: batchCtx,
    });
  });
  return Effect.runPromise(
    program.pipe(Effect.provide(ToolExecutorLayer), Effect.provide(h.layers))
  );
}

function okOutput(r: ToolResult | undefined): string {
  if (!r) throw new Error('missing tool result');
  if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}`);
  return r.output;
}

function intervalFor(h: Harness, callId: string): Interval {
  const found = h.intervals.find((i) => i.callId === callId);
  if (!found) throw new Error(`no execution interval recorded for callId=${callId}`);
  return found;
}

// 严格相交：端点相等不算重叠（串行时后一个的 start 可等于前一个的 end）
const overlaps = (a: Interval, b: Interval): boolean => a.start < b.end && b.start < a.end;

describe('executeBatch 保序波次调度', () => {
  let dir: string;
  let h: Harness;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cc-concurrency-'));
    h = makeHarness();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('只读工具同批并发：三个 read_file 的执行区间两两重叠', async () => {
    await writeFile(join(dir, 'a.txt'), 'A');
    await writeFile(join(dir, 'b.txt'), 'B');
    await writeFile(join(dir, 'c.txt'), 'C');

    const results = await runBatch(
      [
        tc('r1', 'read_file', { path: 'a.txt' }),
        tc('r2', 'read_file', { path: 'b.txt' }),
        tc('r3', 'read_file', { path: 'c.txt' }),
      ],
      { projectPath: dir, model: 'test-model' },
      h
    );

    expect(results.map((r) => r.status)).toEqual(['ok', 'ok', 'ok']);
    const i1 = intervalFor(h, 'r1');
    const i2 = intervalFor(h, 'r2');
    const i3 = intervalFor(h, 'r3');
    expect(overlaps(i1, i2)).toBe(true);
    expect(overlaps(i1, i3)).toBe(true);
    expect(overlaps(i2, i3)).toBe(true);
  });

  it('同文件两次 apply_patch：区间不相交且两处编辑都生效（旧行为会静默丢一次）', async () => {
    const file = join(dir, 'f.txt');
    await writeFile(file, 'AAA\nBBB\n');

    const results = await runBatch(
      [
        tc('e1', 'apply_patch', {
          patch: '*** Begin Patch\n*** Update File: f.txt\n@@\n-AAA\n+XXX\n*** End Patch',
        }),
        tc('e2', 'apply_patch', {
          patch: '*** Begin Patch\n*** Update File: f.txt\n@@\n-BBB\n+YYY\n*** End Patch',
        }),
      ],
      { projectPath: dir, model: 'test-model' },
      h
    );

    expect(results.map((r) => r.status)).toEqual(['ok', 'ok']);
    expect(overlaps(intervalFor(h, 'e1'), intervalFor(h, 'e2'))).toBe(false);

    const content = await readFile(file, 'utf-8');
    expect(content).toContain('XXX');
    expect(content).toContain('YYY');
    expect(content).not.toContain('AAA');
    expect(content).not.toContain('BBB');
  });

  it('结果按声明顺序回填：命令与只读混批不再跨组重排', async () => {
    await writeFile(join(dir, 'a.txt'), 'A');

    const results = await runBatch(
      [
        tc('c1', 'execute_command', { command: 'echo hi' }),
        tc('r1', 'read_file', { path: 'a.txt' }),
      ],
      { projectPath: dir, model: 'test-model' },
      h
    );

    // 旧行为：分组后 concat 成 [read, cmd]，与声明的 [cmd, read] 相反
    expect(results.map((r) => r.id)).toEqual(['c1', 'r1']);
    expect(results.map((r) => r.status)).toEqual(['ok', 'ok']);
  });

  it('写类工具与读零重叠，且读的可见性由声明顺序确定', async () => {
    const file = join(dir, 's.txt');

    for (let i = 0; i < 5; i++) {
      await writeFile(file, 'BEFORE');
      h.clear();
      const before = await runBatch(
        [
          tc('r', 'read_file', { path: 's.txt' }),
          tc('w', 'apply_patch', {
            patch: '*** Begin Patch\n*** Update File: s.txt\n@@\n-BEFORE\n+AFTER\n*** End Patch',
          }),
        ],
        { projectPath: dir, model: 'test-model' },
        h
      );
      expect(okOutput(before[0])).toContain('BEFORE');
      expect(overlaps(intervalFor(h, 'r'), intervalFor(h, 'w'))).toBe(false);

      await writeFile(file, 'BEFORE');
      h.clear();
      const after = await runBatch(
        [
          tc('w', 'apply_patch', {
            patch: '*** Begin Patch\n*** Update File: s.txt\n@@\n-BEFORE\n+AFTER\n*** End Patch',
          }),
          tc('r', 'read_file', { path: 's.txt' }),
        ],
        { projectPath: dir, model: 'test-model' },
        h
      );
      expect(okOutput(after[1])).toContain('AFTER');
      expect(overlaps(intervalFor(h, 'r'), intervalFor(h, 'w'))).toBe(false);
    }
  });

  it('读—写—读切成三波：第二个读确定读到编辑后内容', async () => {
    const file = join(dir, 't.txt');
    await writeFile(file, 'OLD\n');

    const results = await runBatch(
      [
        tc('r1', 'read_file', { path: 't.txt' }),
        tc('e1', 'apply_patch', {
          patch: '*** Begin Patch\n*** Update File: t.txt\n@@\n-OLD\n+NEW\n*** End Patch',
        }),
        tc('r2', 'read_file', { path: 't.txt' }),
      ],
      { projectPath: dir, model: 'test-model' },
      h
    );

    expect(okOutput(results[0])).toContain('OLD');
    expect(okOutput(results[2])).toContain('NEW');
    expect(overlaps(intervalFor(h, 'r1'), intervalFor(h, 'e1'))).toBe(false);
    expect(overlaps(intervalFor(h, 'e1'), intervalFor(h, 'r2'))).toBe(false);
    expect(overlaps(intervalFor(h, 'r1'), intervalFor(h, 'r2'))).toBe(false);
  });

  it('MCP 工具缺省（无 readOnlyHint）独占一波，声明 true 时与只读工具同波', async () => {
    await writeFile(join(dir, 'a.txt'), 'A');
    const calls = [tc('r1', 'read_file', { path: 'a.txt' }), tc('m1', 'srv:slow', {})];
    const makeSpec = (readOnlyHint: boolean): McpToolSpec => ({
      server: 'srv',
      name: 'slow',
      description: 'slow tool',
      inputSchema: {},
      readOnlyHint,
      execute: () => Effect.sleep(Duration.millis(200)).pipe(Effect.as('mcp-ok')),
    });

    h.clear();
    const serial = await runBatch(calls, { projectPath: dir, model: 'test-model' }, h, [
      makeSpec(false),
    ]);
    expect(serial.map((r) => r.status)).toEqual(['ok', 'ok']);
    expect(okOutput(serial[1])).toBe('mcp-ok');
    expect(overlaps(intervalFor(h, 'r1'), intervalFor(h, 'm1'))).toBe(false);

    h.clear();
    const parallel = await runBatch(calls, { projectPath: dir, model: 'test-model' }, h, [
      makeSpec(true),
    ]);
    expect(parallel.map((r) => r.status)).toEqual(['ok', 'ok']);
    expect(overlaps(intervalFor(h, 'r1'), intervalFor(h, 'm1'))).toBe(true);
  });

  it('[read_file, todo_write] 同波并发，控制态写入生效且结果保序', async () => {
    await writeFile(join(dir, 'a.txt'), 'A');

    const results = await runBatch(
      [
        tc('r1', 'read_file', { path: 'a.txt' }),
        tc('t1', 'todo_write', {
          plan: [{ step: 'step one', status: 'pending' }],
        }),
      ],
      { projectPath: dir, sessionId: 'sid-1', model: 'test-model' },
      h
    );

    // todo_write 只写进程内 Map，不触碰工作树 ⇒ 与只读工具同波
    expect(overlaps(intervalFor(h, 'r1'), intervalFor(h, 't1'))).toBe(true);
    expect(results.map((r) => r.id)).toEqual(['r1', 't1']);
    expect(okOutput(results[1])).toBe('Current todo list (1 item):\n1. [pending] step one');
    expect(h.todoStore.get('sid-1')?.[0]?.step).toBe('step one');
  });

  it('[spawn_agent, apply_patch] 零重叠：并发安全的 spawn 自成一波，写入独占一波，先后由声明顺序决定', async () => {
    const results = await runBatch(
      [
        tc('d1', 'spawn_agent', { agentName: 'build', description: 'delegate', prompt: 'go' }),
        tc('w1', 'apply_patch', {
          patch: '*** Begin Patch\n*** Add File: z.txt\n+z\n*** End Patch',
        }),
      ],
      { projectPath: dir, sessionId: 'sid-1', model: 'm' },
      h
    );

    // spawn 只登记后台任务后立即返回，不等待子代理
    expect(okOutput(results[0])).toBe('spawned build (child-1)');
    expect(okOutput(results[1])).toContain('Success');
    const d1 = intervalFor(h, 'd1');
    const w1 = intervalFor(h, 'w1');
    expect(overlaps(d1, w1)).toBe(false);
    expect(d1.end).toBeLessThanOrEqual(w1.start);

    h.clear();
    const reversed = await runBatch(
      [
        tc('w2', 'apply_patch', {
          patch: '*** Begin Patch\n*** Add File: z2.txt\n+z\n*** End Patch',
        }),
        tc('d2', 'spawn_agent', { agentName: 'build', description: 'delegate', prompt: 'go' }),
      ],
      { projectPath: dir, sessionId: 'sid-1', model: 'm' },
      h
    );
    expect(reversed.map((r) => r.id)).toEqual(['w2', 'd2']);
    expect(intervalFor(h, 'w2').end).toBeLessThanOrEqual(intervalFor(h, 'd2').start);
  });

  it('批前已 abort：全部 denied，且没有任何工具启动', async () => {
    await writeFile(join(dir, 'a.txt'), 'A');
    const controller = new AbortController();
    controller.abort();

    const results = await runBatch(
      [
        tc('r1', 'read_file', { path: 'a.txt' }),
        tc('w1', 'apply_patch', {
          patch: '*** Begin Patch\n*** Add File: w.txt\n+x\n*** End Patch',
        }),
        tc('r2', 'read_file', { path: 'a.txt' }),
      ],
      { projectPath: dir, signal: controller.signal, model: 'test-model' },
      h
    );

    expect(results.map((r) => r.status)).toEqual(['denied', 'denied', 'denied']);
    expect(h.hookPoints.filter((p) => p === 'tool.execute.before')).toHaveLength(0);
  });

  it('执行中途 abort：后续工具在各自开始前被拒（两条车道判定时机一致）', async () => {
    await writeFile(join(dir, 'a.txt'), 'A');
    const controller = new AbortController();
    // 第一个工具完成后才 abort，故它自身不受影响；后续工具须在开始前发现自己被中止
    h.onAfter = (_name, index) => {
      if (index === 0) controller.abort();
    };

    const results = await runBatch(
      [
        tc('r1', 'read_file', { path: 'a.txt' }),
        tc('w1', 'apply_patch', {
          patch: '*** Begin Patch\n*** Add File: w.txt\n+x\n*** End Patch',
        }),
        tc('r2', 'read_file', { path: 'a.txt' }),
      ],
      { projectPath: dir, signal: controller.signal, model: 'test-model' },
      h
    );

    expect(results.map((r) => r.status)).toEqual(['ok', 'denied', 'denied']);
    expect(h.hookPoints.filter((p) => p === 'tool.execute.before')).toHaveLength(1);
  });

  it('内置工具的 concurrencySafe 与分类表逐项一致，且无未覆盖工具', () => {
    const expected: Record<string, boolean> = {
      tool_search: true,
      manage_mcp: false,
      list_mcp_resources: true,
      read_mcp_resource: true,
      read_file: true,
      list_dir: true,
      view_image: true,
      apply_patch: false,
      search_code: true,
      search_files: true,
      execute_command: false,
      job_output: true,
      job_list: true,
      job_kill: false,
      fetch_url: true,
      web_search: true,
      browser_navigate: false,
      browser_snapshot: false,
      browser_act: false,
      browser_screenshot: false,
      execute_script: true,
      todo_write: true,
      todo_read: true,
      ask_user: true,
      spawn_agent: true,
      spawn_agents_batch: true,
      wait_agent: true,
      resume_agent: true,
      send_message: true,
      list_agents: true,
      interrupt_agent: false,
      use_skill: true,
      memory_read: true,
      memory_write: false,
      workspace_diff: true,
    };

    const { lookup } = createToolCatalog(ALL_BUILTIN_TOOLS);
    for (const [name, safe] of Object.entries(expected)) {
      expect(lookup(name)?.concurrencySafe, name).toBe(safe);
    }
    expect(ALL_BUILTIN_TOOLS.map((t) => t.name).sort()).toEqual(Object.keys(expected).sort());

    // 未声明的构造出的 runner 收敛为 false（fail-closed）
    expect(lookup('read_file')?.concurrencySafe).toBe(true);
    expect(lookup('nope')).toBeUndefined();
  });
});

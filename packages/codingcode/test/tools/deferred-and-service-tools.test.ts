import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Effect, Layer } from 'effect';
import { createWorkspaceDiffTool } from '@codingcode/checkpoint';
import { HookService } from '@codingcode/hook';
import { memoryReadTool, memoryWriteTool } from '@codingcode/memory';
import { projectSessionsDir } from '@codingcode/session';
import { SkillLayer, SkillService, createUseSkillTool } from '@codingcode/skill';
import { TodoLayer, TodoService } from '@codingcode/todo';
import {
  ToolExecutorLayer,
  ToolExecutorService,
  createListMcpResourcesTool,
  makeToolRegistryLayer,
  createReadMcpResourceTool,
  createToolSearchTool,
} from '@codingcode/tool';
import { ALL_BUILTIN_TOOLS } from '../helpers/builtin-tools.js';
import { useTempProjectBase } from '../helpers/project-base.js';
import { testSandboxPolicy } from '../helpers/sandbox.js';

const tempBase = useTempProjectBase('cc-test-service-tools-');

describe('tool_search deferred activation, Todo disk persistence, and service tools', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'cc-svc-tools-ws-'));
  });

  afterEach(() => {
    if (existsSync(workspaceDir)) {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('hides deferLoading tools initially and activates matching schemas via tool_search', async () => {
    const hookStub = Layer.succeed(HookService, {
      emit: () => Effect.void,
      emitDecision: () => Effect.succeed(null),
      reloadUserHooks: () => Effect.void,
    } as any);
    const live = ToolExecutorLayer.pipe(
      Layer.provide(Layer.mergeAll(hookStub, makeToolRegistryLayer(ALL_BUILTIN_TOOLS)))
    );

    const { beforeNames, afterBrowserNames } = await Effect.runPromise(
      Effect.gen(function* () {
        const exec = yield* ToolExecutorService;
        const catalog = yield* exec.prepare({
          deferUnactivated: true,
          sessionId: 'defer-sess-1',
        });
        const initial = catalog.tools.map((t) => t.name);

        const toolSearchTool = createToolSearchTool(exec);
        yield* toolSearchTool.execute(
          { query: 'browser' },
          { session: { cwd: workspaceDir, sessionId: 'defer-sess-1' }, model: 'test-model' }
        );
        const activated = catalog.tools.map((t) => t.name);
        return { beforeNames: initial, afterBrowserNames: activated };
      }).pipe(Effect.provide(live))
    );

    expect(beforeNames).toContain('tool_search');
    expect(beforeNames).not.toContain('browser_navigate');
    expect(beforeNames).not.toContain('execute_script');

    expect(afterBrowserNames).toContain('browser_navigate');
    expect(afterBrowserNames).toContain('browser_snapshot');
    expect(afterBrowserNames).not.toContain('execute_script');
  });

  it('persists session todo.json across TodoLayer instances and deletes file on dispose', async () => {
    const sessionId = 'persisted-todo-sess';
    const plan = [
      { step: 'inspect code', status: 'completed' as const },
      { step: 'verify tests', status: 'in_progress' as const },
    ];
    const todoFile = join(projectSessionsDir(workspaceDir), `${sessionId}.todo.json`);

    await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* TodoService;
        svc.write(sessionId, plan, workspaceDir);
      }).pipe(Effect.provide(TodoLayer))
    );
    expect(existsSync(todoFile)).toBe(true);

    const reloaded = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* TodoService;
        return svc.read(sessionId, workspaceDir);
      }).pipe(Effect.provide(TodoLayer))
    );
    expect(reloaded).toEqual(plan);

    await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* TodoService;
        yield* svc.dispose(sessionId, workspaceDir);
      }).pipe(Effect.provide(TodoLayer))
    );
    expect(existsSync(todoFile)).toBe(false);
  });

  it('loads built-in automation skill via use_skill and rejects unknown skill names', async () => {
    const ctx = {
      session: { cwd: workspaceDir, sessionId: 'skill-sess' },
      model: 'test-model',
      sandboxPolicy: testSandboxPolicy(workspaceDir),
    };

    const { content, badExit } = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* SkillService;
        const useSkillTool = createUseSkillTool(svc);
        const loaded = (yield* useSkillTool.execute({ name: 'automation' }, ctx)) as string;
        const exit = yield* Effect.exit(useSkillTool.execute({ name: 'nonexistent-skill' }, ctx));
        return { content: loaded, badExit: exit };
      }).pipe(Effect.provide(SkillLayer))
    );

    expect(content).toContain('automations.yaml');
    expect(content).toContain(tempBase.dir.slice(0, 10).replaceAll('\\', '/'));
    expect(badExit._tag).toBe('Failure');
  });

  it('reads, writes, and enforces 16KB byte ceiling in memory_read / memory_write', async () => {
    const ctx = {
      session: { cwd: workspaceDir, sessionId: 'mem-sess' },
      model: 'test-model',
      sandboxPolicy: testSandboxPolicy(workspaceDir),
    };

    const emptyRead = (await Effect.runPromise(memoryReadTool.execute({}, ctx))) as string;
    expect(emptyRead).toContain('empty');

    const oversized = Array.from({ length: 400 }, (_, i) => `### Note ${i}\n${'x'.repeat(60)}`).join(
      '\n'
    );
    await Effect.runPromise(memoryWriteTool.execute({ content: oversized }, ctx));

    const memPath = join(workspaceDir, '.codingcode', 'memory.md');
    const savedBytes = Buffer.byteLength(readFileSync(memPath, 'utf8'), 'utf8');
    expect(savedBytes).toBeLessThanOrEqual(16_385);

    const roundTrip = (await Effect.runPromise(memoryReadTool.execute({}, ctx))) as string;
    expect(roundTrip).toContain('### Note 0');
  });

  it('exposes Shadow Git diffs via workspace_diff and MCP resources via list/read_mcp_resource', async () => {
    const ctx = {
      session: { cwd: workspaceDir, sessionId: 'chk-sess' },
      model: 'test-model',
      sandboxPolicy: testSandboxPolicy(workspaceDir),
    };

    const workspaceDiffTool = createWorkspaceDiffTool({
      getCheckpointDiff: (_target: unknown, turnId?: number) =>
        Effect.succeed({
          turnId: turnId ?? 3,
          files: [
            {
              path: 'src/index.ts',
              status: 'M',
              diff: '--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-old\n+new',
              insertions: 1,
              deletions: 1,
            },
          ],
        }),
    } as any);

    const diffOut = (await Effect.runPromise(
      workspaceDiffTool.execute({ turn_id: 2 }, ctx)
    )) as string;
    expect(diffOut).toContain('Turn: 2');
    expect(diffOut).toContain('M src/index.ts (+1 -1)');
    expect(diffOut).toContain('+new');

    const mockMcp = {
      listResources: () =>
        Effect.succeed([
          {
            server: 'docs-srv',
            uri: 'doc://api/overview',
            name: 'API Overview',
            mimeType: 'text/markdown',
          },
        ]),
      readResource: (_cwd: string, server: string, uri: string) =>
        Effect.succeed(`# Content from ${server}: ${uri}`),
    } as any;
    const listMcpResourcesTool = createListMcpResourcesTool(mockMcp);
    const readMcpResourceTool = createReadMcpResourceTool(mockMcp);

    const listOut = (await Effect.runPromise(listMcpResourcesTool.execute({}, ctx))) as string;
    const readOut = (await Effect.runPromise(
      readMcpResourceTool.execute({ server: 'docs-srv', uri: 'doc://api/overview' }, ctx)
    )) as string;

    expect(listOut).toContain('[docs-srv] doc://api/overview');
    expect(readOut).toBe('# Content from docs-srv: doc://api/overview');
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Effect, Layer, ManagedRuntime, Queue } from 'effect';
import {
  SubagentRunRegistryLayer,
  SubagentRunRegistryService,
  SubagentRunnerService,
  createSpawnAgentsBatchTool,
  createWaitAgentTool,
} from '@codingcode/subagent';
import { EventSinkService, type FrameBody } from '@codingcode/sink';
import { HookService } from '@codingcode/hook';
import { MailboxLayer, MailboxService } from '@codingcode/mailbox';
import { SessionLayer } from '@codingcode/session';
import { TurnRegistryLayer, TurnRegistryService } from '@codingcode/turn';
import { useTempProjectBase } from '../helpers/project-base.js';
import { testSandboxPolicy } from '../helpers/sandbox.js';

useTempProjectBase('cc-test-subagent-upgrade-');

function makeSubagentHarness(
  onRun: (prompt: string, opts: any, childIndex: number) => AsyncGenerator<FrameBody>
) {
  const capturedPrompts: string[] = [];
  let seq = 0;

  const sinkLayer = Layer.succeed(EventSinkService, {
    attach: () => Effect.succeed(Effect.runSync(Queue.unbounded<FrameBody>())),
    detach: () => Effect.void,
    emit: () => Effect.void,
  } as any);

  const hooksLayer = Layer.succeed(HookService, {
    emit: () => Effect.void,
    emitDecision: () => Effect.succeed(null),
    reloadUserHooks: () => Effect.void,
  } as any);

  const runnerLayer = Layer.succeed(SubagentRunnerService, {
    runSubagent: (parts: readonly any[], opts: any) =>
      Effect.sync(() => {
        const idx = ++seq;
        const promptText = parts.map((p) => p.text ?? '').join('\n');
        capturedPrompts.push(promptText);
        return {
          sessionId: `child-${idx}`,
          stream: onRun(promptText, opts, idx),
        };
      }),
  } as any);

  const turnLayer = TurnRegistryLayer.pipe(Layer.provide(sinkLayer));
  const registryLayer = SubagentRunRegistryLayer.pipe(
    Layer.provide(
      Layer.mergeAll(runnerLayer, MailboxLayer, sinkLayer, hooksLayer, turnLayer, SessionLayer)
    )
  );
  const fullLayer = Layer.mergeAll(
    sinkLayer,
    hooksLayer,
    MailboxLayer,
    SessionLayer,
    turnLayer,
    runnerLayer,
    registryLayer
  );

  return {
    capturedPrompts,
    rt: ManagedRuntime.make(fullLayer),
  };
}

describe('subagent batch fan-out, multi-wait, and report archival', () => {
  let tempDirs: string[] = [];

  beforeEach(() => {
    tempDirs = [];
  });

  afterEach(() => {
    for (const dir of tempDirs) {
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('fans out batch items via spawn_agents_batch, supports wait_agent any/all/steer, and archives >4000-token reports', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cc-batch-cwd-'));
    tempDirs.push(cwd);

    const { capturedPrompts, rt } = makeSubagentHarness((_prompt, _opts, idx) =>
      (async function* () {
        if (idx === 1) {
          yield {
            family: 'event',
            event: { type: 'text_delta', text: 'alpha '.repeat(4500) },
          } as FrameBody;
          yield { family: 'transition', transition: { to: 'end', reason: 'done' } } as FrameBody;
          return;
        }
        await new Promise((r) => setTimeout(r, 250));
        yield { family: 'event', event: { type: 'text_delta', text: 'slow-done' } } as FrameBody;
        yield { family: 'transition', transition: { to: 'end', reason: 'done' } } as FrameBody;
      })()
    );

    try {
      const ctx = {
        session: { cwd, sessionId: 'parent-batch' },
        model: 'test-model',
        sandboxPolicy: testSandboxPolicy(cwd),
      };

      const { spawnAgentsBatchTool, waitAgentTool } = await rt.runPromise(
        Effect.gen(function* () {
          const hooks = yield* HookService;
          const subagents = yield* SubagentRunRegistryService;
          const turn = yield* TurnRegistryService;
          return {
            spawnAgentsBatchTool: createSpawnAgentsBatchTool({ hooks, subagents, turn }),
            waitAgentTool: createWaitAgentTool(turn),
          };
        })
      );

      const batchOut = (await rt.runPromise(
        spawnAgentsBatchTool.execute(
          {
            items: [{ module: 'auth' }, { module: 'billing' }, { module: 'search' }],
            prompt_template: 'Review module {{module}}',
            max_concurrency: 2,
          },
          ctx
        )
      )) as string;

      expect(capturedPrompts).toEqual(['Review module auth', 'Review module billing']);
      expect(batchOut).toContain('child-1');
      expect(batchOut).toContain('child-2');
      expect(batchOut).toContain('1 remaining');

      await rt.runPromise(
        Effect.gen(function* () {
          const turn = yield* TurnRegistryService;
          yield* turn.claim({ sessionId: 'child-1', turnId: 1, parentSessionId: 'parent-batch' });
          yield* turn.claim({ sessionId: 'child-2', turnId: 1, parentSessionId: 'parent-batch' });
          yield* turn.transition('child-1', { kind: 'complete', reason: 'done' });
        })
      );

      await new Promise((r) => setTimeout(r, 80));

      const anyOut = (await rt.runPromise(
        waitAgentTool.execute(
          { session_ids: ['child-1', 'child-2'], return_when: 'any', timeoutMs: 10_000 },
          ctx
        )
      )) as string;
      expect(anyOut).toContain('child-1: completed');
      expect(anyOut).toContain('child-2: running');

      await rt.runPromise(
        Effect.gen(function* () {
          const turn = yield* TurnRegistryService;
          yield* turn.claim({ sessionId: 'parent-batch', turnId: 1 });
        })
      );
      setTimeout(() => {
        void rt.runPromise(
          Effect.gen(function* () {
            const turn = yield* TurnRegistryService;
            yield* turn.submit('parent-batch', {
              id: 'u-steer',
              parts: [{ type: 'text', text: 'pause wait' }],
            });
          })
        );
      }, 40);

      const steeredSingle = await rt.runPromise(
        waitAgentTool.execute({ session_ids: ['child-2'], timeoutMs: 15_000 }, ctx)
      );
      expect(steeredSingle).toBe('steered');

      const mail = await rt.runPromise(
        Effect.gen(function* () {
          const mb = yield* MailboxService;
          return yield* mb.drain('parent-batch');
        })
      );
      const firstResult = mail.find(
        (m) => m.type === 'subagent_result' && m.sessionId === 'child-1'
      );
      expect(firstResult).toBeDefined();
      const reportMatch = firstResult!.content.match(/saved at ([^\]]+\.final-report\.md)/);
      expect(reportMatch?.[1]).toBeDefined();
      expect(readFileSync(reportMatch![1]!, 'utf8').length).toBeGreaterThan(20_000);
    } finally {
      await rt.dispose();
    }
  }, 20_000);
});

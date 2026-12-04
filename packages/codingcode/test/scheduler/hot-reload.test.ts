import { describe, it, expect } from 'vitest';
import { join } from 'path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { AgentService } from '@codingcode/agent';
import {
  SchedulerLayer,
  SchedulerService,
  readAutomations,
  writeAutomations,
} from '@codingcode/scheduler';
import type { FrameBody } from '@codingcode/sink';
import { useTempHome } from '../helpers/temp-home.js';

const tempHome = useTempHome('cc-test-scheduler-hot-reload-');

describe('SchedulerService hot-reload and fresh-disk execution', () => {
  it('reads latest automation fields on execution and preserves concurrent disk edits when writing lastRunAt', async () => {
    const receivedInputs: string[] = [];
    const agentLayer = Layer.succeed(AgentService, {
      runTurn: (parts: readonly any[]) =>
        Effect.sync(() => {
          receivedInputs.push(parts.map((p) => p.text ?? '').join('\n'));
          const stream: AsyncGenerator<FrameBody> = (async function* () {
            yield {
              family: 'transition',
              transition: { to: 'end', reason: 'done' },
            } as FrameBody;
          })();
          return { kind: 'turn' as const, sessionId: 'auto-sess-99', stream };
        }),
    } as any);

    const agentRt = ManagedRuntime.make(agentLayer);
    const schedRt = ManagedRuntime.make(SchedulerLayer);

    try {
      const scheduler = await schedRt.runPromise(SchedulerService);
      scheduler.setRuntime(agentRt);
      scheduler.initialize();

      const created = scheduler.add({
        name: 'Nightly Check',
        description: 'stale-prompt',
        cron: '0 3 * * *',
        projectCwd: tempHome.home,
      });

      const automationsFile = join(tempHome.configDir, 'automations.yaml');
      const diskCopy = readAutomations(automationsFile);
      diskCopy[0]!.description = 'updated-prompt-from-disk';
      diskCopy.push({
        id: 'keep-me-2',
        name: 'Concurrent Entry',
        description: 'other prompt',
        cron: '0 4 * * *',
        timezone: 'Asia/Shanghai',
        sandbox: 'read-only',
        enabled: true,
        projectCwd: tempHome.home,
        runOnce: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastRunAt: null,
        lastSessionId: null,
      });
      writeAutomations(diskCopy, automationsFile);

      const sessionId = await scheduler.runOnce(created.id);
      expect(sessionId).toBe('auto-sess-99');
      expect(receivedInputs).toEqual(['updated-prompt-from-disk']);

      const afterRun = readAutomations(automationsFile);
      expect(afterRun.map((a) => a.id)).toEqual([created.id, 'keep-me-2']);
      expect(afterRun[0]!.lastSessionId).toBe('auto-sess-99');
      expect(afterRun[0]!.lastRunAt).not.toBeNull();

      scheduler.stopAll();
    } finally {
      const scheduler = await schedRt.runPromise(SchedulerService);
      scheduler.stopAll();
      await schedRt.dispose();
      await agentRt.dispose();
    }
  });

  it('tolerates malformed entries during hot-reload reconciliation without crashing', async () => {
    const schedRt = ManagedRuntime.make(SchedulerLayer);
    try {
      const scheduler = await schedRt.runPromise(SchedulerService);
      scheduler.initialize();

      const automationsFile = join(tempHome.configDir, 'automations.yaml');
      writeAutomations(
        [
          {
            id: 'valid-1',
            name: 'Valid',
            description: 'check',
            cron: '*/15 * * * *',
            timezone: 'Asia/Shanghai',
            sandbox: 'read-only',
            enabled: true,
            projectCwd: tempHome.home,
            runOnce: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            lastRunAt: null,
            lastSessionId: null,
          },
          {
            id: 'broken-cron',
            name: 'Broken',
            description: 'bad cron',
            cron: 'invalid cron expression',
            timezone: 'Asia/Shanghai',
            sandbox: 'read-only',
            enabled: true,
            projectCwd: tempHome.home,
            runOnce: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            lastRunAt: null,
            lastSessionId: null,
          },
        ],
        automationsFile
      );

      await new Promise((r) => setTimeout(r, 350));
      expect(scheduler.list()).toHaveLength(2);
      scheduler.stopAll();
    } finally {
      const scheduler = await schedRt.runPromise(SchedulerService);
      scheduler.stopAll();
      await schedRt.dispose();
    }
  });
});

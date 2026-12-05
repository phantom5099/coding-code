import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { createBashTool } from '@codingcode/bash';
import {
  JobRegistryLayer,
  JobRegistryService,
  Utf8RingBuffer,
  createJobKillTool,
  createJobListTool,
  createJobOutputTool,
} from '@codingcode/jobs';
import { EventSinkLayer } from '@codingcode/sink';
import { MailboxLayer, MailboxService } from '@codingcode/mailbox';
import { SessionLayer, SessionService } from '@codingcode/session';
import { TurnRegistryLayer, TurnRegistryService } from '@codingcode/turn';
import { useTempProjectBase } from '../../../helpers/project-base.js';
import { testSandboxPolicy } from '../../../helpers/sandbox.js';

useTempProjectBase('cc-test-jobs-home-');

function makeJobsRuntime() {
  const turnLayer = TurnRegistryLayer.pipe(Layer.provide(EventSinkLayer));
  const jobsLayer = JobRegistryLayer.pipe(
    Layer.provide(Layer.mergeAll(SessionLayer, MailboxLayer, turnLayer))
  );
  const fullLayer = Layer.mergeAll(
    EventSinkLayer,
    SessionLayer,
    MailboxLayer,
    turnLayer,
    jobsLayer
  );
  return ManagedRuntime.make(fullLayer);
}

async function makeJobsBoundTools(rt: ReturnType<typeof makeJobsRuntime>) {
  const reg = await rt.runPromise(JobRegistryService);
  return {
    bashTool: createBashTool(reg),
    jobKillTool: createJobKillTool(reg),
    jobListTool: createJobListTool(reg),
    jobOutputTool: createJobOutputTool(reg),
  };
}

function extractJobId(text: string): string {
  const m = text.match(/\b(job_[a-f0-9]+)\b/);
  if (!m?.[1]) throw new Error(`Expected job_id in output, got:\n${text}`);
  return m[1];
}

describe('Utf8RingBuffer and background jobs lifecycle', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'cc-jobs-cwd-'));
  });

  afterEach(() => {
    if (existsSync(workspaceDir)) {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('preserves split multi-byte UTF-8 codepoints, spills overflow to disk, and compacts on settle', async () => {
    const spillFile = join(workspaceDir, 'spill', 'job.log');
    const ring = new Utf8RingBuffer(spillFile, 64, 16);

    try {
      const hanzi = Buffer.from('中', 'utf8'); // 3 bytes: E4 B8 AD
      ring.append(hanzi.subarray(0, 2));

      const partialRead = ring.readUnread();
      expect(partialRead.text).toBe('');

      ring.append(hanzi.subarray(2));
      const completedRead = ring.readUnread();
      expect(completedRead.text).toBe('中');

      const bigPayload = Buffer.from('A'.repeat(80) + 'TAIL_END', 'utf8');
      ring.append(bigPayload);

      const overflowSlice = ring.readUnread();
      expect(overflowSlice.droppedBytes).toBeGreaterThan(0);
      expect(overflowSlice.text.endsWith('TAIL_END')).toBe(true);

      ring.compactOnSettle();
      expect(ring.tailText().length).toBeLessThanOrEqual(16);

      await new Promise((r) => setTimeout(r, 50));
      expect(ring.overflowLogPath).toBe(spillFile);
      expect(readFileSync(spillFile, 'utf8')).toContain('TAIL_END');
    } finally {
      ring.closeSpill();
    }
  });

  it('runs background command, isolates owner sessions, and delivers JobSettlementEvent to mailbox', async () => {
    const rt = makeJobsRuntime();
    try {
      const { bashTool, jobListTool, jobOutputTool } = await makeJobsBoundTools(rt);
      const state = await rt.runPromise(
        Effect.gen(function* () {
          const session = yield* SessionService;
          return yield* session.create({
            cwd: workspaceDir,
            model: 'test-model',
            permissionMode: 'unrestricted',
          });
        })
      );

      const ownerCtx = {
        session: { cwd: workspaceDir, sessionId: state.sessionId },
        model: 'test-model',
        sandboxPolicy: testSandboxPolicy(workspaceDir),
      };
      const otherCtx = {
        session: { cwd: workspaceDir, sessionId: 'other-session' },
        model: 'test-model',
        sandboxPolicy: testSandboxPolicy(workspaceDir),
      };

      const startOut = (await rt.runPromise(
        bashTool.execute(
          {
            command: `node -e "setTimeout(() => console.log('bg-marker-77'), 60)"`,
            timeout_ms: 5000,
            run_in_background: true,
          },
          ownerCtx
        )
      )) as string;
      const jobId = extractJobId(startOut);

      const otherList = (await rt.runPromise(jobListTool.execute({}, otherCtx))) as string;
      expect(otherList).not.toContain(jobId);

      const crossReadExit = await rt.runPromiseExit(
        jobOutputTool.execute(
          { job_id: jobId, wait: false, timeout_ms: 1000, max_bytes: 4096 },
          otherCtx
        )
      );
      expect(crossReadExit._tag).toBe('Failure');

      const waitedOut = (await rt.runPromise(
        jobOutputTool.execute(
          { job_id: jobId, wait: true, timeout_ms: 10_000, max_bytes: 65_536 },
          ownerCtx
        )
      )) as string;
      expect(waitedOut).toContain('bg-marker-77');
      expect(waitedOut).toContain('completed');

      await new Promise((r) => setTimeout(r, 60));
      const mailItems = await rt.runPromise(
        Effect.gen(function* () {
          const mailbox = yield* MailboxService;
          return yield* mailbox.drain(state.sessionId);
        })
      );
      const settlement = mailItems.find((m) => m.type === 'job_settlement');
      expect(settlement).toBeDefined();
      if (settlement?.type === 'job_settlement') {
        expect(settlement.jobId).toBe(jobId);
        expect(settlement.status).toBe('completed');
        expect(settlement.exitCode).toBe(0);
        expect(settlement.content).toContain('bg-marker-77');
      }
    } finally {
      await rt.dispose();
    }
  }, 20_000);

  it('promotes foreground command to background job on timeout without killing it', async () => {
    const rt = makeJobsRuntime();
    try {
      const { bashTool, jobOutputTool } = await makeJobsBoundTools(rt);
      const ctx = {
        session: { cwd: workspaceDir, sessionId: 'promote-sess' },
        model: 'test-model',
        sandboxPolicy: testSandboxPolicy(workspaceDir),
      };

      const script =
        "console.log('early-chunk'); setTimeout(() => { console.log('late-chunk'); }, 450);";
      const fgOut = (await rt.runPromise(
        bashTool.execute(
          {
            command: `node -e "${script}"`,
            timeout_ms: 150,
          },
          ctx
        )
      )) as string;

      const jobId = extractJobId(fgOut);
      const finalOut = (await rt.runPromise(
        jobOutputTool.execute(
          { job_id: jobId, wait: true, timeout_ms: 10_000, max_bytes: 65_536 },
          ctx
        )
      )) as string;

      expect(finalOut).toContain('late-chunk');
      expect(finalOut).toContain('completed');
    } finally {
      await rt.dispose();
    }
  }, 20_000);

  it('yields early from job_output wait when user submits steer input, then terminates via job_kill', async () => {
    const rt = makeJobsRuntime();
    try {
      const { bashTool, jobKillTool, jobOutputTool } = await makeJobsBoundTools(rt);
      const sessionId = 'steer-sess';
      const ctx = {
        session: { cwd: workspaceDir, sessionId },
        model: 'test-model',
        sandboxPolicy: testSandboxPolicy(workspaceDir),
      };

      await rt.runPromise(
        Effect.gen(function* () {
          const turn = yield* TurnRegistryService;
          yield* turn.claim({ sessionId, turnId: 1 });
        })
      );

      const startOut = (await rt.runPromise(
        bashTool.execute(
          {
            command: `node -e "setInterval(() => {}, 1000)"`,
            timeout_ms: 5000,
            run_in_background: true,
          },
          ctx
        )
      )) as string;
      const jobId = extractJobId(startOut);

      const startedAt = Date.now();
      setTimeout(() => {
        void rt.runPromise(
          Effect.gen(function* () {
            const turn = yield* TurnRegistryService;
            yield* turn.submit(sessionId, {
              id: 'steer-1',
              parts: [{ type: 'text', text: 'check something else first' }],
            });
          })
        );
      }, 80);

      const waitOut = (await rt.runPromise(
        jobOutputTool.execute(
          { job_id: jobId, wait: true, timeout_ms: 15_000, max_bytes: 4096 },
          ctx
        )
      )) as string;
      const elapsed = Date.now() - startedAt;

      expect(elapsed).toBeLessThan(3000);
      expect(waitOut).toContain('steered');

      const killOut = (await rt.runPromise(jobKillTool.execute({ job_id: jobId }, ctx))) as string;
      expect(killOut).toContain('killed');

      const listAfter = await rt.runPromise(
        Effect.gen(function* () {
          const reg = yield* JobRegistryService;
          return yield* reg.list(sessionId);
        })
      );
      expect(listAfter[0]?.status).toBe('killed');
    } finally {
      await rt.dispose();
    }
  }, 20_000);

  it('appends sandbox hint on non-escalated permission/network failure and omits it when escalated', async () => {
    const bashTool = createBashTool();
    const defaultPolicy = {
      ...testSandboxPolicy(workspaceDir, 'unrestricted'),
      mode: 'workspace-write' as const,
      enforcement: 'disabled' as const,
    };
    const defaultOut = (await Effect.runPromise(
      bashTool.execute(
        {
          command: `node -e "console.error('Error: getaddrinfo ENOTFOUND registry.npmjs.org'); process.exit(1)"`,
          timeout_ms: 10_000,
        },
        {
          session: { cwd: workspaceDir, sessionId: 'hint-sess' },
          model: 'test-model',
          sandboxPolicy: defaultPolicy,
        }
      )
    )) as string;

    const escalatedOut = (await Effect.runPromise(
      bashTool.execute(
        {
          command: `node -e "console.error('Error: getaddrinfo ENOTFOUND registry.npmjs.org'); process.exit(1)"`,
          timeout_ms: 10_000,
          sandbox_permissions: 'require_escalated',
        },
        {
          session: { cwd: workspaceDir, sessionId: 'hint-sess' },
          model: 'test-model',
          sandboxPolicy: testSandboxPolicy(workspaceDir, 'danger-full-access'),
        }
      )
    )) as string;

    expect(defaultOut).toContain('require_escalated');
    expect(escalatedOut).not.toContain('require_escalated');
  }, 20_000);
});

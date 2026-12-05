import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { Deferred, Effect, Layer } from 'effect';
import { AgentError, projectDataDir } from '@codingcode/util';
import {
  JOB_SETTLEMENT_PREFIX,
  SessionService,
  type JobSettlementEvent,
  type SessionLocator,
} from '@codingcode/session';
import { MailboxService } from '@codingcode/mailbox';
import { TurnRegistryService } from '@codingcode/turn';
import { JobRegistryService } from './port.js';
import { Utf8RingBuffer } from './ring-buffer.js';
import type {
  AdoptJobRequest,
  JobOutputReadOptions,
  JobOutputResult,
  JobStatus,
  JobSummary,
  JobWaitReason,
} from './types.js';

const MAX_CONCURRENT_JOBS_PER_OWNER = 8;

const DEFAULT_DENIAL_PATTERNS: readonly RegExp[] = [
  /\b(?:EACCES|EPERM|EROFS|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN)\b/i,
  /Operation not permitted/i,
  /Permission denied/i,
  /Access is denied/i,
  /Read-only file system/i,
];

export function detectSandboxDenialHint(
  output: string,
  denialSignatures?: readonly RegExp[],
  escalated?: boolean
): string {
  if (escalated || !output) return '';
  const patterns = [...(denialSignatures ?? []), ...DEFAULT_DENIAL_PATTERNS];
  if (!patterns.some((re) => re.test(output))) return '';
  return '[Sandbox] Command output matches a filesystem or network sandbox restriction. If host-wide write or network access is genuinely required, retry execute_command with sandbox_permissions="require_escalated" and provide a clear justification.';
}

function terminateProcessTree(proc: ChildProcess): void {
  const pid = proc.pid;
  if (process.platform === 'win32' && pid) {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => undefined);
    } catch {
      // fallback below
    }
  }
  try {
    proc.kill('SIGTERM');
  } catch {
    // ignore already exited
  }
}

interface JobRecord {
  readonly jobId: string;
  readonly owner: SessionLocator;
  readonly command: string;
  readonly cwd: string;
  readonly proc: ChildProcess;
  readonly ring: Utf8RingBuffer;
  readonly startedAt: number;
  readonly settled: Deferred.Deferred<void>;
  readonly cleanup?: () => Promise<void>;
  readonly denialSignatures?: readonly RegExp[];
  readonly escalated?: boolean;
  status: JobStatus;
  endedAt?: number;
  exitCode: number | null;
  killedByUser: boolean;
  settledFlag: boolean;
}

function summarize(rec: JobRecord): JobSummary {
  return {
    jobId: rec.jobId,
    ownerSessionId: rec.owner.sessionId,
    command: rec.command,
    cwd: rec.cwd,
    ...(rec.proc.pid !== undefined ? { pid: rec.proc.pid } : {}),
    status: rec.status,
    startedAt: rec.startedAt,
    ...(rec.endedAt !== undefined ? { endedAt: rec.endedAt } : {}),
    exitCode: rec.exitCode,
    totalBytes: rec.ring.totalBytes,
    unreadBytes: rec.ring.unreadBytes,
    ...(rec.ring.overflowLogPath ? { overflowLogPath: rec.ring.overflowLogPath } : {}),
  };
}

export const JobRegistryLayer = Layer.scoped(
  JobRegistryService,
  Effect.gen(function* () {
    const session = yield* SessionService;
    const mailbox = yield* MailboxService;
    const turn = yield* TurnRegistryService;
    const jobs = new Map<string, JobRecord>();

    const getOwnedJob = (ownerSessionId: string, jobId: string): Effect.Effect<JobRecord, AgentError> => {
      const rec = jobs.get(jobId);
      if (!rec || rec.owner.sessionId !== ownerSessionId) {
        return Effect.fail(new AgentError('TOOL_EXECUTION_FAILED', `Unknown job_id: ${jobId}`));
      }
      return Effect.succeed(rec);
    };

    const settleJob = (rec: JobRecord, code: number | null, errMessage?: string, suppressNotify = false) => {
      if (rec.settledFlag) return;
      rec.settledFlag = true;
      if (errMessage) {
        rec.ring.append(Buffer.from(`\n[process error] ${errMessage}\n`, 'utf8'));
      }
      rec.exitCode = code;
      rec.endedAt = Date.now();
      rec.status = rec.killedByUser ? 'killed' : code === 0 ? 'completed' : 'failed';

      const tail = rec.ring.tailText(8_192);
      rec.ring.compactOnSettle();

      void (rec.cleanup?.() ?? Promise.resolve()).catch(() => undefined);
      Effect.runSync(Deferred.succeed(rec.settled, void 0));

      if (suppressNotify) return;

      const sandboxHint =
        rec.status === 'failed'
          ? detectSandboxDenialHint(tail, rec.denialSignatures, rec.escalated)
          : '';
      const content = [
        JOB_SETTLEMENT_PREFIX,
        `Job ID: ${rec.jobId}`,
        `Command: ${rec.command}`,
        `Status: ${rec.status} (exit code: ${code ?? 'null'})`,
        rec.ring.overflowLogPath ? `Overflow log: ${rec.ring.overflowLogPath}` : '',
        'Tail output:',
        tail || '(no output)',
        sandboxHint,
      ]
        .filter(Boolean)
        .join('\n');

      const event: JobSettlementEvent = {
        type: 'job_settlement',
        uuid: randomUUID(),
        jobId: rec.jobId,
        command: rec.command,
        status: rec.status === 'killed' ? 'killed' : rec.status === 'completed' ? 'completed' : 'failed',
        exitCode: code,
        content,
      };

      Effect.runFork(
        session
          .appendEvent(rec.owner, event)
          .pipe(
            Effect.andThen(
              mailbox.offer({ recipientSessionId: rec.owner.sessionId, item: event })
            ),
            Effect.ignore
          )
      );
    };

    const adopt = (req: AdoptJobRequest): Effect.Effect<JobSummary, AgentError> =>
      Effect.gen(function* () {
        let activeForOwner = 0;
        for (const rec of jobs.values()) {
          if (rec.owner.sessionId === req.owner.sessionId && rec.status === 'running') {
            activeForOwner++;
          }
        }
        if (activeForOwner >= MAX_CONCURRENT_JOBS_PER_OWNER) {
          return yield* Effect.fail(
            new AgentError(
              'TOOL_EXECUTION_FAILED',
              `Concurrent background job limit (${MAX_CONCURRENT_JOBS_PER_OWNER}) reached for this session`
            )
          );
        }

        const jobId = `job_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
        const spillPath = join(
          projectDataDir(req.owner.cwd),
          'sessions',
          req.owner.sessionId,
          'jobs',
          `${jobId}.log`
        );
        const ring = new Utf8RingBuffer(spillPath);
        for (const chunk of req.initialChunks ?? []) {
          ring.append(chunk);
        }

        const settled = yield* Deferred.make<void>();
        const rec: JobRecord = {
          jobId,
          owner: req.owner,
          command: req.command,
          cwd: req.cwd,
          proc: req.proc,
          ring,
          startedAt: Date.now(),
          settled,
          ...(req.cleanup ? { cleanup: req.cleanup } : {}),
          ...(req.denialSignatures ? { denialSignatures: req.denialSignatures } : {}),
          ...(req.escalated !== undefined ? { escalated: req.escalated } : {}),
          status: 'running',
          exitCode: null,
          killedByUser: false,
          settledFlag: false,
        };
        jobs.set(jobId, rec);

        const onData = (chunk: Buffer) => {
          rec.ring.append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        };
        req.proc.stdout?.on('data', onData);
        req.proc.stderr?.on('data', onData);

        req.proc.once('error', (err) => {
          settleJob(rec, null, err.message);
        });
        req.proc.once('close', (code) => {
          settleJob(rec, code);
        });

        if (req.proc.exitCode !== null || req.proc.signalCode !== null) {
          settleJob(rec, req.proc.exitCode);
        }

        return summarize(rec);
      });

    const waitJob = (
      rec: JobRecord,
      timeoutMs: number,
      signal?: AbortSignal
    ): Effect.Effect<JobWaitReason> => {
      if (rec.status !== 'running') return Effect.succeed<JobWaitReason>('settled');
      const abortEffect = signal
        ? Effect.async<JobWaitReason>((resume) => {
            if (signal.aborted) {
              resume(Effect.succeed('aborted'));
              return;
            }
            const onAbort = () => resume(Effect.succeed('aborted'));
            signal.addEventListener('abort', onAbort, { once: true });
            return Effect.sync(() => signal.removeEventListener('abort', onAbort));
          })
        : Effect.never;

      return Effect.raceAll([
        Deferred.await(rec.settled).pipe(Effect.as<JobWaitReason>('settled')),
        Effect.sleep(timeoutMs).pipe(Effect.as<JobWaitReason>('timeout')),
        turn.waitForSteer(rec.owner.sessionId).pipe(Effect.as<JobWaitReason>('steered')),
        abortEffect,
      ]);
    };

    const readOutput = (
      ownerSessionId: string,
      jobId: string,
      opts?: JobOutputReadOptions
    ): Effect.Effect<JobOutputResult, AgentError> =>
      Effect.gen(function* () {
        const rec = yield* getOwnedJob(ownerSessionId, jobId);
        let waitReason: JobWaitReason | undefined;
        if (opts?.wait) {
          waitReason = yield* waitJob(rec, opts.timeoutMs ?? 30_000, opts.signal);
        }
        const slice = rec.ring.readUnread(opts?.maxBytes ?? 65_536);
        return {
          summary: summarize(rec),
          output: slice.text,
          droppedBytes: slice.droppedBytes,
          ...(waitReason ? { waitReason } : {}),
        };
      });

    const list = (ownerSessionId: string): Effect.Effect<readonly JobSummary[]> =>
      Effect.sync(() => {
        const out: JobSummary[] = [];
        for (const rec of jobs.values()) {
          if (rec.owner.sessionId === ownerSessionId) {
            out.push(summarize(rec));
          }
        }
        return out;
      });

    const kill = (ownerSessionId: string, jobId: string): Effect.Effect<JobSummary, AgentError> =>
      Effect.gen(function* () {
        const rec = yield* getOwnedJob(ownerSessionId, jobId);
        if (rec.status === 'running') {
          rec.killedByUser = true;
          terminateProcessTree(rec.proc);
          yield* Effect.race(Deferred.await(rec.settled), Effect.sleep(1500));
          if (!rec.settledFlag) {
            try {
              rec.proc.kill('SIGKILL');
            } catch {
              // ignore
            }
            settleJob(rec, null);
          }
        }
        return summarize(rec);
      });

    const disposeOwner = (ownerSessionId: string): Effect.Effect<void> =>
      Effect.sync(() => {
        for (const [id, rec] of jobs) {
          const matchesOwner =
            rec.owner.sessionId === ownerSessionId ||
            rec.owner.parentSessionId === ownerSessionId ||
            Boolean(rec.owner.parentChain?.includes(ownerSessionId));
          if (!matchesOwner) continue;
          if (rec.status === 'running') {
            rec.killedByUser = true;
            terminateProcessTree(rec.proc);
            settleJob(rec, null, undefined, true);
          }
          rec.ring.destroySpill();
          jobs.delete(id);
        }
      });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const rec of jobs.values()) {
          if (rec.status === 'running') {
            rec.killedByUser = true;
            terminateProcessTree(rec.proc);
            settleJob(rec, null, undefined, true);
          }
          rec.ring.destroySpill();
        }
        jobs.clear();
      })
    );

    return {
      adopt,
      readOutput,
      list,
      kill,
      disposeOwner,
    };
  })
);

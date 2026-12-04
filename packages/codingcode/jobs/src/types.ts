import type { ChildProcess } from 'child_process';
import type { SessionLocator } from '@codingcode/session';

export type JobStatus = 'running' | 'completed' | 'failed' | 'killed';

export type JobWaitReason = 'settled' | 'timeout' | 'steered' | 'aborted';

export interface JobSummary {
  readonly jobId: string;
  readonly ownerSessionId: string;
  readonly command: string;
  readonly cwd: string;
  readonly pid?: number;
  readonly status: JobStatus;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly exitCode: number | null;
  readonly totalBytes: number;
  readonly unreadBytes: number;
  readonly overflowLogPath?: string;
}

export interface AdoptJobRequest {
  readonly owner: SessionLocator;
  readonly command: string;
  readonly cwd: string;
  readonly proc: ChildProcess;
  readonly initialChunks?: readonly Buffer[];
  readonly cleanup?: () => Promise<void>;
  readonly denialSignatures?: readonly RegExp[];
  readonly escalated?: boolean;
}

export interface JobOutputReadOptions {
  readonly wait?: boolean;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export interface JobOutputResult {
  readonly summary: JobSummary;
  readonly output: string;
  readonly droppedBytes: number;
  readonly waitReason?: JobWaitReason;
}

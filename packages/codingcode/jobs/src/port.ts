import { Context } from 'effect';
import type { Effect } from 'effect';
import type { AgentError } from '@codingcode/util';
import type {
  AdoptJobRequest,
  JobOutputReadOptions,
  JobOutputResult,
  JobSummary,
} from './types.js';

export interface JobRegistryShape {
  adopt(req: AdoptJobRequest): Effect.Effect<JobSummary, AgentError>;
  readOutput(
    ownerSessionId: string,
    jobId: string,
    opts?: JobOutputReadOptions
  ): Effect.Effect<JobOutputResult, AgentError>;
  list(ownerSessionId: string): Effect.Effect<readonly JobSummary[]>;
  kill(ownerSessionId: string, jobId: string): Effect.Effect<JobSummary, AgentError>;
  disposeOwner(ownerSessionId: string): Effect.Effect<void>;
}

export class JobRegistryService extends Context.Tag('JobRegistry')<
  JobRegistryService,
  JobRegistryShape
>() {}

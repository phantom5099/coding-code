import { Context } from 'effect';
import type { Effect } from 'effect';
import type { AgentError } from '@codingcode/util';
import type { TranscriptionRequest, TranscriptionResult } from './types.js';

export interface TranscriptionShape {
  transcribe(req: TranscriptionRequest): Effect.Effect<TranscriptionResult, AgentError>;
}

export class TranscriptionService extends Context.Tag('Transcription')<
  TranscriptionService,
  TranscriptionShape
>() {}

import type { Effect } from 'effect';
import type { AgentError } from '@codingcode/util';

/** 单次语音转写请求字节上限（对齐 OpenAI Audio Transcriptions 25 MB 上限） */
export const MAX_TRANSCRIPTION_BYTES = 25 * 1024 * 1024;

export interface TranscriptionRequest {
  readonly audio: Uint8Array;
  readonly mimeType: string;
  readonly filename?: string;
  readonly language?: string;
  readonly prompt?: string;
  readonly signal?: AbortSignal;
}

export interface TranscriptionResult {
  readonly text: string;
  readonly language?: string;
  readonly durationInSeconds?: number;
}

/** 转写后端统一契约；云端 REST 与本地离线推理均实现此接口 */
export interface TranscriptionProvider {
  readonly id: string;
  transcribe(req: TranscriptionRequest): Effect.Effect<TranscriptionResult, AgentError>;
}

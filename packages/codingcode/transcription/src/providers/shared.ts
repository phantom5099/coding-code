import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import {
  validateTranscriptionApiKeyEnv,
  validateTranscriptionBaseUrl,
} from '@codingcode/infra';
import type { TranscriptionRequest, TranscriptionResult } from '../types.js';

export const TRANSCRIPTION_TIMEOUT_MS = 60_000;

export function parseBaseUrl(raw: string): string {
  try {
    return validateTranscriptionBaseUrl(raw);
  } catch (e) {
    throw new AgentError('CONFIG_INVALID', e instanceof Error ? e.message : String(e));
  }
}

export function resolveApiKey(apiKeyEnv: string): string {
  let envName: string;
  try {
    envName = validateTranscriptionApiKeyEnv(apiKeyEnv);
  } catch (e) {
    throw new AgentError('CONFIG_INVALID', e instanceof Error ? e.message : String(e));
  }
  const rawKey = Object.hasOwn(process.env, envName) ? process.env[envName] : undefined;
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!key) {
    throw new AgentError(
      'CONFIG_MISSING',
      `Transcription API key not found. Set environment variable "${envName}".`,
      { context: { apiKeyEnv: envName } }
    );
  }
  return key;
}

export function normalizeMimeType(mimeType: string): string {
  return mimeType.trim().toLowerCase().split(';')[0]?.trim() ?? '';
}

export function mapHttpError(status: number, bodyText: string, statusText: string): AgentError {
  let detail = bodyText.trim();
  try {
    const parsed = JSON.parse(detail) as {
      error?: { message?: unknown } | unknown;
      message?: unknown;
      error_msg?: unknown;
    };
    if (
      typeof parsed.error === 'object' &&
      parsed.error !== null &&
      typeof (parsed.error as { message?: unknown }).message === 'string'
    ) {
      detail = (parsed.error as { message: string }).message;
    } else if (typeof parsed.error === 'string') {
      detail = parsed.error;
    } else if (typeof parsed.message === 'string') {
      detail = parsed.message;
    } else if (typeof parsed.error_msg === 'string') {
      detail = parsed.error_msg;
    }
  } catch {
    // keep raw text
  }
  const summary = detail.slice(0, 300) || statusText || `HTTP ${status}`;
  if (status === 401 || status === 403) {
    return new AgentError(
      'CONFIG_INVALID',
      `Transcription authentication failed (${status}): ${summary}`
    );
  }
  if (status === 408 || status === 504) {
    return new AgentError('LLM_TIMEOUT', `Transcription timed out (${status}): ${summary}`);
  }
  if (status === 429) {
    return new AgentError('LLM_RATE_LIMITED', `Transcription rate limited: ${summary}`);
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return AgentError.invalidInput(`Transcription request rejected (${status}): ${summary}`);
  }
  return new AgentError('LLM_FAILED', `Transcription failed (${status}): ${summary}`);
}

export function runTranscriptionEffect(
  req: TranscriptionRequest,
  execute: (signal: AbortSignal) => Promise<TranscriptionResult>
): Effect.Effect<TranscriptionResult, AgentError> {
  return Effect.suspend(() => {
    let fiberAborted = false;
    return Effect.tryPromise({
      try: async (fiberSignal) => {
        fiberAborted = fiberSignal.aborted;
        fiberSignal.addEventListener(
          'abort',
          () => {
            fiberAborted = true;
          },
          { once: true }
        );
        if (req.audio.byteLength === 0) {
          throw AgentError.invalidInput('Audio payload is empty');
        }
        const timeoutSignal = AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS);
        const signals = req.signal
          ? [fiberSignal, req.signal, timeoutSignal]
          : [fiberSignal, timeoutSignal];
        return await execute(AbortSignal.any(signals));
      },
      catch: (err) => {
        if (err instanceof AgentError) return err;
        if (req.signal?.aborted || fiberAborted) {
          return new AgentError('AGENT_ABORTED', 'Transcription aborted by caller', { cause: err });
        }
        if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
          return AgentError.llmTimeout(TRANSCRIPTION_TIMEOUT_MS);
        }
        return new AgentError(
          'LLM_FAILED',
          `Transcription request failed: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err }
        );
      },
    });
  });
}

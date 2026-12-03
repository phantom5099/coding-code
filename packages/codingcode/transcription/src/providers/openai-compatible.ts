import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import {
  validateTranscriptionApiKeyEnv,
  validateTranscriptionBaseUrl,
  type TranscriptionConfig,
} from '@codingcode/infra';
import {
  MAX_TRANSCRIPTION_BYTES,
  type TranscriptionProvider,
  type TranscriptionRequest,
  type TranscriptionResult,
} from '../types.js';

const TRANSCRIPTION_TIMEOUT_MS = 60_000;

interface OpenAITranscriptionPayload {
  readonly text?: unknown;
  readonly language?: unknown;
  readonly duration?: unknown;
}

function parseBaseUrl(raw: string): string {
  try {
    return validateTranscriptionBaseUrl(raw);
  } catch (e) {
    throw new AgentError('CONFIG_INVALID', e instanceof Error ? e.message : String(e));
  }
}

function resolveApiKey(apiKeyEnv: string): string {
  let envName: string;
  try {
    envName = validateTranscriptionApiKeyEnv(apiKeyEnv);
  } catch (e) {
    throw new AgentError('CONFIG_INVALID', e instanceof Error ? e.message : String(e));
  }
  const key = process.env[envName]?.trim();
  if (!key) {
    throw new AgentError(
      'CONFIG_MISSING',
      `Transcription API key not found. Set environment variable "${envName}".`,
      { context: { apiKeyEnv: envName } }
    );
  }
  return key;
}

function extensionForMime(mimeType: string): string {
  const normalized = mimeType.toLowerCase();
  if (normalized === 'audio/wav' || normalized === 'audio/x-wav') return 'wav';
  if (normalized === 'audio/mpeg' || normalized === 'audio/mp3') return 'mp3';
  if (normalized === 'audio/webm') return 'webm';
  if (normalized === 'audio/ogg') return 'ogg';
  if (normalized === 'audio/mp4' || normalized === 'audio/m4a') return 'm4a';
  return 'wav';
}

function mapHttpError(status: number, bodyText: string, statusText: string): AgentError {
  let detail = bodyText.trim();
  try {
    const parsed = JSON.parse(detail) as { error?: { message?: unknown } | unknown };
    if (
      typeof parsed.error === 'object' &&
      parsed.error !== null &&
      typeof (parsed.error as { message?: unknown }).message === 'string'
    ) {
      detail = (parsed.error as { message: string }).message;
    } else if (typeof parsed.error === 'string') {
      detail = parsed.error;
    }
  } catch {
    // keep raw text
  }
  const summary = detail.slice(0, 300) || statusText || `HTTP ${status}`;
  if (status === 401 || status === 403) {
    return new AgentError('CONFIG_INVALID', `Transcription authentication failed (${status}): ${summary}`);
  }
  if (status === 429) {
    return new AgentError('LLM_RATE_LIMITED', `Transcription rate limited: ${summary}`);
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return AgentError.invalidInput(`Transcription request rejected (${status}): ${summary}`);
  }
  return new AgentError('LLM_FAILED', `Transcription failed (${status}): ${summary}`);
}

export function createOpenAICompatibleTranscriptionProvider(
  cfg: TranscriptionConfig
): TranscriptionProvider {
  return {
    id: 'openai-compatible',
    transcribe(req: TranscriptionRequest): Effect.Effect<TranscriptionResult, AgentError> {
      let fiberAborted = false;
      return Effect.tryPromise({
        try: async (fiberSignal) => {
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
          if (req.audio.byteLength > MAX_TRANSCRIPTION_BYTES) {
            throw AgentError.invalidInput(
              `Audio exceeds maximum size of ${MAX_TRANSCRIPTION_BYTES} bytes`
            );
          }
          const baseUrl = parseBaseUrl(cfg.baseUrl);
          const model = cfg.model.trim();
          if (!model) {
            throw new AgentError('CONFIG_INVALID', 'Transcription model must not be empty');
          }
          const apiKey = resolveApiKey(cfg.apiKeyEnv);

          const ext = extensionForMime(req.mimeType);
          const filename = req.filename?.trim() || `speech.${ext}`;
          const bytes = new Uint8Array(req.audio);
          const formData = new FormData();
          formData.append('file', new Blob([bytes], { type: req.mimeType }), filename);
          formData.append('model', model);

          const language = req.language?.trim() || cfg.language.trim();
          if (language) formData.append('language', language);

          const prompt = req.prompt?.trim();
          if (prompt) formData.append('prompt', prompt);

          const timeoutSignal = AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS);
          const signals = req.signal
            ? [fiberSignal, req.signal, timeoutSignal]
            : [fiberSignal, timeoutSignal];
          const signal = AbortSignal.any(signals);

          const response = await fetch(`${baseUrl}/audio/transcriptions`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
            },
            body: formData,
            signal,
          });

          if (!response.ok) {
            const bodyText = await response.text().catch(() => '');
            throw mapHttpError(response.status, bodyText, response.statusText);
          }

          const payload = (await response.json()) as OpenAITranscriptionPayload;
          const text = typeof payload.text === 'string' ? payload.text.trim() : '';
          return {
            text,
            ...(typeof payload.language === 'string' && payload.language
              ? { language: payload.language }
              : {}),
            ...(typeof payload.duration === 'number' && Number.isFinite(payload.duration)
              ? { durationInSeconds: payload.duration }
              : {}),
          };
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
    },
  };
}

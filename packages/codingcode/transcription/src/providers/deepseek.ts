import { AgentError } from '@codingcode/util';
import type { TranscriptionConfig } from '@codingcode/infra';
import type {
  TranscriptionProvider,
  TranscriptionRequest,
  TranscriptionResult,
} from '../types.js';
import {
  mapHttpError,
  normalizeMimeType,
  parseBaseUrl,
  resolveApiKey,
  runTranscriptionEffect,
} from './shared.js';

/** DeepSeek /v1/tools/asr 单次上传上限为 8 MiB */
const DEEPSEEK_MAX_AUDIO_BYTES = 8 * 1024 * 1024;

interface DeepSeekAsrPayload {
  readonly request_id?: unknown;
  readonly text?: unknown;
  readonly duration_ms?: unknown;
}

function resolveDeepSeekAsrUrl(rawBaseUrl: string): string {
  const baseUrl = parseBaseUrl(rawBaseUrl);
  if (baseUrl.endsWith('/tools/asr')) return baseUrl;
  if (baseUrl.endsWith('/tools')) return `${baseUrl}/asr`;
  if (baseUrl.endsWith('/v1')) return `${baseUrl}/tools/asr`;
  return `${baseUrl}/v1/tools/asr`;
}

function resolveDeepSeekFormat(mimeType: string): { contentType: string; ext: string } {
  const normalized = normalizeMimeType(mimeType);
  if (normalized === 'audio/wav' || normalized === 'audio/x-wav') {
    return { contentType: 'audio/wav', ext: 'wav' };
  }
  if (normalized === 'audio/ogg' || normalized === 'application/ogg') {
    return { contentType: 'audio/ogg', ext: 'ogg' };
  }
  throw AgentError.invalidInput(
    `DeepSeek ASR only supports WAV or Ogg audio, received "${mimeType}"`
  );
}

export function createDeepSeekTranscriptionProvider(
  cfg: TranscriptionConfig
): TranscriptionProvider {
  return {
    id: 'deepseek',
    transcribe(req: TranscriptionRequest) {
      return runTranscriptionEffect(req, async (signal): Promise<TranscriptionResult> => {
        if (req.audio.byteLength > DEEPSEEK_MAX_AUDIO_BYTES) {
          throw AgentError.invalidInput(
            `DeepSeek ASR audio exceeds maximum size of ${DEEPSEEK_MAX_AUDIO_BYTES} bytes (8 MiB)`
          );
        }
        const format = resolveDeepSeekFormat(req.mimeType);
        const endpoint = resolveDeepSeekAsrUrl(cfg.baseUrl);
        const apiKey = resolveApiKey(cfg.apiKeyEnv);

        const filename = req.filename?.trim() || `speech.${format.ext}`;
        const formData = new FormData();
        formData.append(
          'file',
          new Blob([new Uint8Array(req.audio)], { type: format.contentType }),
          filename
        );

        const response = await fetch(endpoint, {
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

        const payload = (await response.json()) as DeepSeekAsrPayload;
        const text = typeof payload.text === 'string' ? payload.text.trim() : '';
        return {
          text,
          ...(typeof payload.duration_ms === 'number' && Number.isFinite(payload.duration_ms)
            ? { durationInSeconds: payload.duration_ms / 1000 }
            : {}),
        };
      });
    },
  };
}

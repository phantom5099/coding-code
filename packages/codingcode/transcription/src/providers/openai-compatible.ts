import { AgentError } from '@codingcode/util';
import type { TranscriptionConfig } from '@codingcode/infra';
import {
  MAX_TRANSCRIPTION_BYTES,
  type TranscriptionProvider,
  type TranscriptionRequest,
  type TranscriptionResult,
} from '../types.js';
import {
  mapHttpError,
  normalizeMimeType,
  parseBaseUrl,
  resolveApiKey,
  runTranscriptionEffect,
} from './shared.js';

interface OpenAITranscriptionPayload {
  readonly text?: unknown;
  readonly language?: unknown;
  readonly duration?: unknown;
}

function extensionForMime(mimeType: string): string {
  const normalized = normalizeMimeType(mimeType);
  if (normalized === 'audio/wav' || normalized === 'audio/x-wav') return 'wav';
  if (normalized === 'audio/mpeg' || normalized === 'audio/mp3') return 'mp3';
  if (normalized === 'audio/webm') return 'webm';
  if (normalized === 'audio/ogg') return 'ogg';
  if (normalized === 'audio/mp4' || normalized === 'audio/m4a') return 'm4a';
  return 'wav';
}

export function createOpenAICompatibleTranscriptionProvider(
  cfg: TranscriptionConfig
): TranscriptionProvider {
  return {
    id: 'openai-compatible',
    transcribe(req: TranscriptionRequest) {
      return runTranscriptionEffect(req, async (signal): Promise<TranscriptionResult> => {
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
      });
    },
  };
}

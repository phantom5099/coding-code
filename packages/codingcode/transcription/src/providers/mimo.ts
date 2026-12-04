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

/** 小米 MiMo input_audio Base64 编码后载荷上限为 10 MB */
const MIMO_MAX_ENCODED_BYTES = 10 * 1024 * 1024;

interface MiMoCompletionPayload {
  readonly choices?: ReadonlyArray<{
    readonly message?: {
      readonly content?: unknown;
    };
  }>;
}

function resolveMiMoCompletionsUrl(rawBaseUrl: string): string {
  const baseUrl = parseBaseUrl(rawBaseUrl);
  if (baseUrl.endsWith('/chat/completions')) return baseUrl;
  const parsed = new URL(baseUrl);
  if (parsed.pathname === '/' || parsed.pathname === '') {
    return `${baseUrl}/v1/chat/completions`;
  }
  return `${baseUrl}/chat/completions`;
}

function resolveMiMoAudioFormat(mimeType: string): { format: 'wav' | 'mp3'; dataMime: string } {
  const normalized = normalizeMimeType(mimeType);
  if (normalized === 'audio/wav' || normalized === 'audio/x-wav') {
    return { format: 'wav', dataMime: 'audio/wav' };
  }
  if (normalized === 'audio/mpeg' || normalized === 'audio/mp3') {
    return { format: 'mp3', dataMime: 'audio/mpeg' };
  }
  throw AgentError.invalidInput(
    `MiMo ASR only supports WAV or MP3 audio, received "${mimeType}"`
  );
}

function resolveMiMoAsrLanguage(raw: string): 'auto' | 'zh' | 'en' {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'zh' || normalized.startsWith('zh-')) return 'zh';
  if (normalized === 'en' || normalized.startsWith('en-')) return 'en';
  return 'auto';
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'object' &&
        part !== null &&
        typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .join('')
      .trim();
  }
  return '';
}

export function createMiMoTranscriptionProvider(
  cfg: TranscriptionConfig
): TranscriptionProvider {
  return {
    id: 'mimo',
    transcribe(req: TranscriptionRequest) {
      return runTranscriptionEffect(req, async (signal): Promise<TranscriptionResult> => {
        const formatInfo = resolveMiMoAudioFormat(req.mimeType);
        const prefix = `data:${formatInfo.dataMime};base64,`;
        const estimatedEncodedLength = prefix.length + Math.ceil(req.audio.byteLength / 3) * 4;
        if (estimatedEncodedLength > MIMO_MAX_ENCODED_BYTES) {
          throw AgentError.invalidInput(
            `MiMo ASR encoded audio exceeds maximum size of ${MIMO_MAX_ENCODED_BYTES} bytes`
          );
        }

        const endpoint = resolveMiMoCompletionsUrl(cfg.baseUrl);
        const model = cfg.model.trim();
        if (!model) {
          throw new AgentError('CONFIG_INVALID', 'Transcription model must not be empty');
        }
        const apiKey = resolveApiKey(cfg.apiKeyEnv);

        const dataUrl = `${prefix}${Buffer.from(req.audio).toString('base64')}`;
        const language = resolveMiMoAsrLanguage(req.language?.trim() || cfg.language.trim());

        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            asr_options: { language },
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'input_audio',
                    input_audio: {
                      data: dataUrl,
                      format: formatInfo.format,
                    },
                  },
                ],
              },
            ],
          }),
          signal,
        });

        if (!response.ok) {
          const bodyText = await response.text().catch(() => '');
          throw mapHttpError(response.status, bodyText, response.statusText);
        }

        const payload = (await response.json()) as MiMoCompletionPayload;
        const text = extractMessageText(payload.choices?.[0]?.message?.content);
        return { text };
      });
    },
  };
}

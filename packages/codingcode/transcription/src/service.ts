import { Effect, Layer } from 'effect';
import { AgentError } from '@codingcode/util';
import { loadConfig, type TranscriptionConfig } from '@codingcode/infra';
import { TranscriptionService } from './port.js';
import { createDeepSeekTranscriptionProvider } from './providers/deepseek.js';
import { createMiMoTranscriptionProvider } from './providers/mimo.js';
import { createOpenAICompatibleTranscriptionProvider } from './providers/openai-compatible.js';
import type { TranscriptionProvider, TranscriptionRequest, TranscriptionResult } from './types.js';

export type TranscriptionProviderFactory = (
  cfg: TranscriptionConfig
) => Effect.Effect<TranscriptionProvider, AgentError>;

export const resolveTranscriptionProvider: TranscriptionProviderFactory = (cfg) => {
  if (!cfg.enabled) {
    return Effect.fail(
      new AgentError('CONFIG_INVALID', 'Speech transcription is disabled in settings')
    );
  }
  switch (cfg.driver) {
    case 'openai-compatible':
      return Effect.succeed(createOpenAICompatibleTranscriptionProvider(cfg));
    case 'deepseek':
      return Effect.succeed(createDeepSeekTranscriptionProvider(cfg));
    case 'mimo':
      return Effect.succeed(createMiMoTranscriptionProvider(cfg));
    default:
      return Effect.fail(
        new AgentError('CONFIG_INVALID', `Unsupported transcription driver: ${String(cfg.driver)}`)
      );
  }
};

export function makeTranscriptionLayer(
  factory: TranscriptionProviderFactory = resolveTranscriptionProvider,
  readConfig: () => TranscriptionConfig = () => loadConfig().transcription
): Layer.Layer<TranscriptionService> {
  return Layer.succeed(TranscriptionService, {
    transcribe(req: TranscriptionRequest): Effect.Effect<TranscriptionResult, AgentError> {
      return Effect.gen(function* () {
        const cfg = yield* Effect.try({
          try: () => readConfig(),
          catch: (e) =>
            e instanceof AgentError ? e : new AgentError('CONFIG_INVALID', String(e)),
        });
        const provider = yield* factory(cfg);
        return yield* provider.transcribe(req);
      });
    },
  });
}

export const TranscriptionLayer = makeTranscriptionLayer();

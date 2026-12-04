import * as HttpRouter from '@effect/platform/HttpRouter';
import { Effect } from 'effect';
import {
  isTranscriptionDriver,
  loadConfig,
  updateTranscriptionConfig,
  validateTranscriptionApiKeyEnv,
  validateTranscriptionBaseUrl,
  type TranscriptionConfig,
} from '@codingcode/infra';
import { AgentError } from '@codingcode/util';
import type { TranscriptionConfigView } from '../dto.js';
import { json, readJson, type Handler, type Router } from '../handler.js';

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function readTranscriptionConfigView(): TranscriptionConfigView {
  const cfg = loadConfig().transcription;
  const envName = cfg.apiKeyEnv.trim();
  const rawVal = envName && Object.hasOwn(process.env, envName) ? process.env[envName] : undefined;
  const apiKeyConfigured = typeof rawVal === 'string' && rawVal.trim().length > 0;
  return {
    ...cfg,
    apiKeyConfigured,
  };
}

const getTranscriptionSettings: Handler = Effect.sync(() => json(readTranscriptionConfigView()));

const putTranscriptionSettings: Handler = Effect.gen(function* () {
  const rawBody = yield* readJson<unknown>();
  if (!isRecord(rawBody)) {
    return yield* Effect.fail(
      new AgentError('CONFIG_INVALID', 'Request body must be a JSON object')
    );
  }
  const body = rawBody;
  const patch: Partial<TranscriptionConfig> = {};

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') {
      return yield* Effect.fail(new AgentError('CONFIG_INVALID', 'enabled must be a boolean'));
    }
    patch.enabled = body.enabled;
  }

  if (body.driver !== undefined) {
    if (!isTranscriptionDriver(body.driver)) {
      return yield* Effect.fail(
        new AgentError('CONFIG_INVALID', `Invalid transcription driver: ${String(body.driver)}`)
      );
    }
    patch.driver = body.driver;
  }

  if (body.baseUrl !== undefined) {
    if (typeof body.baseUrl !== 'string') {
      return yield* Effect.fail(
        new AgentError('CONFIG_INVALID', 'baseUrl must be a string')
      );
    }
    patch.baseUrl = yield* Effect.try({
      try: () => validateTranscriptionBaseUrl(body.baseUrl as string),
      catch: (e) =>
        new AgentError('CONFIG_INVALID', e instanceof Error ? e.message : String(e)),
    });
  }

  if (body.apiKeyEnv !== undefined) {
    if (typeof body.apiKeyEnv !== 'string') {
      return yield* Effect.fail(
        new AgentError('CONFIG_INVALID', 'apiKeyEnv must be a string')
      );
    }
    patch.apiKeyEnv = yield* Effect.try({
      try: () => validateTranscriptionApiKeyEnv(body.apiKeyEnv as string),
      catch: (e) =>
        new AgentError('CONFIG_INVALID', e instanceof Error ? e.message : String(e)),
    });
  }

  const effectiveDriver = patch.driver ?? loadConfig().transcription.driver;

  if (body.model !== undefined) {
    if (typeof body.model !== 'string') {
      return yield* Effect.fail(new AgentError('CONFIG_INVALID', 'model must be a string'));
    }
    const trimmedModel = body.model.trim();
    if (!trimmedModel && effectiveDriver !== 'deepseek') {
      return yield* Effect.fail(
        new AgentError('CONFIG_INVALID', 'model must be a non-empty string')
      );
    }
    patch.model = trimmedModel;
  }

  if (body.language !== undefined) {
    if (typeof body.language !== 'string') {
      return yield* Effect.fail(new AgentError('CONFIG_INVALID', 'language must be a string'));
    }
    patch.language = body.language.trim();
  }

  updateTranscriptionConfig(patch);
  return json(readTranscriptionConfigView());
});

export const addTranscriptionSettingsRoutes = (router: Router): Router =>
  router.pipe(
    HttpRouter.get('/api/settings/transcription', getTranscriptionSettings),
    HttpRouter.put('/api/settings/transcription', putTranscriptionSettings)
  );

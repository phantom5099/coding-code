import * as HttpRouter from '@effect/platform/HttpRouter';
import { Effect } from 'effect';
import {
  isValidMaxSteps,
  isValidMaxStopContinuations,
  loadConfig,
  updateAppConfig,
  updateContextCompactionModel,
} from '@codingcode/infra';
import { AgentError, isPermissionMode } from '@codingcode/util';
import type { AgentConfigView } from '../dto.js';
import { json, readJson, type Handler, type Router } from '../handler.js';

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function readAgentConfig(): AgentConfigView {
  const cfg = loadConfig();
  return {
    maxSteps: cfg.maxSteps,
    maxStopContinuations: cfg.maxStopContinuations,
    permissionMode: cfg.permissionMode,
  };
}

const getConfig: Handler = Effect.sync(() => json(readAgentConfig()));

const putConfig: Handler = Effect.gen(function* () {
  const rawBody = yield* readJson<unknown>();
  if (!isRecord(rawBody)) {
    return yield* Effect.fail(
      new AgentError('CONFIG_INVALID', 'Request body must be a JSON object')
    );
  }
  const body = rawBody as {
    maxSteps?: unknown;
    maxStopContinuations?: unknown;
    permissionMode?: unknown;
  };

  if (body.maxSteps !== undefined && !isValidMaxSteps(body.maxSteps)) {
    return yield* Effect.fail(
      new AgentError('CONFIG_INVALID', `Invalid maxSteps: ${String(body.maxSteps)}`)
    );
  }
  if (
    body.maxStopContinuations !== undefined &&
    !isValidMaxStopContinuations(body.maxStopContinuations)
  ) {
    return yield* Effect.fail(
      new AgentError(
        'CONFIG_INVALID',
        `Invalid maxStopContinuations: ${String(body.maxStopContinuations)}`
      )
    );
  }
  if (body.permissionMode !== undefined && !isPermissionMode(body.permissionMode)) {
    return yield* Effect.fail(
      new AgentError('CONFIG_INVALID', `Invalid permissionMode: ${String(body.permissionMode)}`)
    );
  }

  updateAppConfig({
    ...(body.maxSteps !== undefined ? { maxSteps: body.maxSteps } : {}),
    ...(body.maxStopContinuations !== undefined
      ? { maxStopContinuations: body.maxStopContinuations }
      : {}),
    ...(body.permissionMode !== undefined ? { permissionMode: body.permissionMode } : {}),
  });
  return json(readAgentConfig());
});

const setCompactionModel: Handler = Effect.gen(function* () {
  const rawBody = yield* readJson<unknown>();
  if (!isRecord(rawBody) || typeof rawBody.compactionModel !== 'string') {
    return yield* Effect.fail(new AgentError('CONFIG_INVALID', 'compactionModel must be a string'));
  }
  updateContextCompactionModel(rawBody.compactionModel);
  return json({ compactionModel: rawBody.compactionModel });
});

export const addAgentSettingsRoutes = (router: Router): Router =>
  router.pipe(
    HttpRouter.get('/api/settings/agent/config', getConfig),
    HttpRouter.post('/api/settings/agent/config', putConfig),
    HttpRouter.post('/api/settings/context/compaction-model', setCompactionModel)
  );

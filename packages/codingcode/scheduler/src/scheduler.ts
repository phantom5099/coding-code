import { existsSync, mkdirSync, watch, type FSWatcher } from 'fs';
import { Layer, Effect, ManagedRuntime } from 'effect';
import { CronJob } from 'cron';
import { randomUUID } from 'crypto';
import { createLogger } from '@codingcode/infra';
import type {
  Automation,
  CreateAutomationInput,
  UpdateAutomationInput,
} from './types.js';
import { readAutomations, writeAutomations } from './store.js';
import { AgentService } from '@codingcode/agent';
import { activeModelId, textPart } from '@codingcode/model';
import { SchedulerService } from './port.js';
import { BYPASS_PERMISSION_MODE, getGlobalDir } from '@codingcode/util';

const logger = createLogger();

const TIMEOUT_MS = 5 * 60 * 1000;
const WATCH_DEBOUNCE_MS = 150;

function createAutomation(input: CreateAutomationInput): Automation {
  const now = Date.now();
  return {
    id: randomUUID().slice(0, 8),
    name: input.name,
    description: input.description,
    cron: input.cron,
    timezone: input.timezone ?? 'Asia/Shanghai',
    sandbox: input.sandbox ?? 'workspace-write',
    enabled: true,
    projectCwd: input.projectCwd,
    runOnce: input.runOnce ?? false,
    createdAt: now,
    updatedAt: now,
    lastRunAt: null,
    lastSessionId: null,
  };
}

function applyAutomationPatch(auto: Automation, patch: UpdateAutomationInput): Automation {
  return {
    ...auto,
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.cron !== undefined ? { cron: patch.cron } : {}),
    ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
    ...(patch.sandbox !== undefined ? { sandbox: patch.sandbox } : {}),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.runOnce !== undefined ? { runOnce: patch.runOnce } : {}),
    updatedAt: Date.now(),
  };
}

interface ActiveCronEntry {
  readonly job: CronJob;
  readonly cron: string;
  readonly timezone: string;
}

function isValidAutomationEntry(raw: unknown): raw is Automation {
  if (!raw || typeof raw !== 'object') return false;
  const a = raw as Record<string, unknown>;
  return (
    typeof a.id === 'string' &&
    a.id.length > 0 &&
    typeof a.name === 'string' &&
    typeof a.description === 'string' &&
    typeof a.cron === 'string' &&
    a.cron.length > 0 &&
    typeof a.projectCwd === 'string' &&
    a.projectCwd.length > 0 &&
    (a.sandbox === 'read-only' || a.sandbox === 'workspace-write')
  );
}

export const SchedulerLayer = Layer.effect(
  SchedulerService,
  Effect.sync(() => {
    const jobs = new Map<string, ActiveCronEntry>();
    let _rt: ManagedRuntime.ManagedRuntime<AgentService, unknown> | null = null;
    let watcher: FSWatcher | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let suppressWatchUntil = 0;

    function writeAutomationsInternal(automations: readonly Automation[]): void {
      suppressWatchUntil = Date.now() + 300;
      writeAutomations(automations);
    }

    function scheduleAutomation(auto: Automation): void {
      if (!auto.enabled) return;
      const tz = auto.timezone || 'Asia/Shanghai';
      try {
        const autoId = auto.id;
        const job = new CronJob(
          auto.cron,
          () => {
            executeAutomationById(autoId, { removeIfRunOnce: true }).catch((e) =>
              logger.error(`Automation ${autoId} failed:`, e)
            );
          },
          null,
          true,
          tz
        );
        jobs.set(auto.id, { job, cron: auto.cron, timezone: tz });
      } catch (err) {
        logger.warn(`Skipping automation "${auto.id}" due to invalid cron/timezone:`, err);
      }
    }

    function reconcileFromDisk(): void {
      let rawList: Automation[];
      try {
        rawList = readAutomations();
      } catch (err) {
        logger.warn('Failed to parse automations.yaml during hot-reload:', err);
        return;
      }

      const validById = new Map<string, Automation>();
      for (const item of rawList) {
        if (!isValidAutomationEntry(item)) {
          logger.warn('Ignoring malformed automation entry in automations.yaml');
          continue;
        }
        validById.set(item.id, item);
      }

      for (const [id, existing] of jobs) {
        const next = validById.get(id);
        const nextTz = next?.timezone || 'Asia/Shanghai';
        if (!next || !next.enabled || next.cron !== existing.cron || nextTz !== existing.timezone) {
          existing.job.stop();
          jobs.delete(id);
        }
      }

      for (const [id, auto] of validById) {
        if (auto.enabled && !jobs.has(id)) {
          scheduleAutomation(auto);
        }
      }
    }

    function startWatcher(): void {
      if (watcher) return;
      const globalDir = getGlobalDir();
      try {
        if (!existsSync(globalDir)) {
          mkdirSync(globalDir, { recursive: true });
        }
        watcher = watch(globalDir, (_eventType, filename) => {
          if (Date.now() < suppressWatchUntil) return;
          if (filename && !/^automations\.(yaml|yml)$/i.test(String(filename))) return;
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            reconcileFromDisk();
          }, WATCH_DEBOUNCE_MS);
        });
        watcher.on('error', () => undefined);
        watcher.unref?.();
      } catch {
        watcher = null;
      }
    }

    async function executeAutomationById(
      automationId: string,
      opts: { readonly removeIfRunOnce: boolean }
    ): Promise<string | null> {
      if (!_rt) return null;
      const current = readAutomations().find((a) => a.id === automationId);
      if (!current) return null;

      logger.info(`Running automation: ${current.name} (${current.id})`);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

      try {
        const turnResult = await _rt.runPromise(
          Effect.gen(function* () {
            const agent = yield* AgentService;
            return yield* agent.runTurn([textPart(current.description)], {
              cwd: current.projectCwd,
              signal: controller.signal,
              model: activeModelId(),
              permissionMode: BYPASS_PERMISSION_MODE,
              sandbox: { mode: current.sandbox },
            });
          })
        );
        if (turnResult.kind === 'queued') return null;
        const { stream, sessionId } = turnResult;

        for await (const body of stream) {
          if (
            body.family === 'transition' &&
            body.transition.to === 'end' &&
            body.transition.reason === 'error'
          ) {
            logger.error(`Automation ${current.id} agent error:`, body.transition.error);
          }
        }

        const latestList = readAutomations();
        const idx = latestList.findIndex((a) => a.id === automationId);
        if (idx >= 0) {
          const latest = latestList[idx]!;
          if (opts.removeIfRunOnce && latest.runOnce) {
            latestList.splice(idx, 1);
            jobs.get(automationId)?.job.stop();
            jobs.delete(automationId);
          } else {
            latestList[idx] = {
              ...latest,
              lastRunAt: Date.now(),
              lastSessionId: sessionId,
            };
          }
          writeAutomationsInternal(latestList);
        }

        logger.info(`Automation ${current.id} completed. Session: ${sessionId}`);
        return sessionId;
      } finally {
        clearTimeout(timeout);
      }
    }

    return {
      setRuntime(rt: ManagedRuntime.ManagedRuntime<AgentService, unknown>): void {
        _rt = rt;
      },

      initialize(): void {
        reconcileFromDisk();
        startWatcher();
        logger.info(`Scheduler initialized with ${jobs.size} automations`);
      },

      list(): Automation[] {
        return readAutomations();
      },

      add(input: CreateAutomationInput): Automation {
        const automations = readAutomations();
        const auto = createAutomation(input);
        automations.push(auto);
        writeAutomationsInternal(automations);
        scheduleAutomation(auto);
        return auto;
      },

      update(id: string, patch: UpdateAutomationInput): Automation | null {
        const automations = readAutomations();
        const idx = automations.findIndex((a) => a.id === id);
        if (idx < 0) return null;

        const next = applyAutomationPatch(automations[idx]!, patch);
        automations[idx] = next;
        writeAutomationsInternal(automations);

        jobs.get(id)?.job.stop();
        jobs.delete(id);
        scheduleAutomation(next);

        return next;
      },

      remove(id: string): boolean {
        const automations = readAutomations();
        const idx = automations.findIndex((a) => a.id === id);
        if (idx < 0) return false;

        automations.splice(idx, 1);
        writeAutomationsInternal(automations);

        jobs.get(id)?.job.stop();
        jobs.delete(id);
        return true;
      },

      async runOnce(id: string): Promise<string | null> {
        return executeAutomationById(id, { removeIfRunOnce: false });
      },

      stopAll(): void {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        if (watcher) {
          watcher.close();
          watcher = null;
        }
        for (const [, entry] of jobs) {
          entry.job.stop();
        }
        jobs.clear();
      },
    };
  })
);

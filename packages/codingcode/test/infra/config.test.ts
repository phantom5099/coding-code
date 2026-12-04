import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { parse as parseYaml } from 'yaml';
import {
  DEFAULT_CONFIG,
  loadConfig,
  updateAppConfig,
  updateContextCompactionModel,
  updateMemoryModel,
  updateTranscriptionConfig,
} from '@codingcode/infra';

const TMP_DIR = resolve(__dirname, '..', '..', '.tmp-test-config');

function tmpPath(): string {
  return resolve(TMP_DIR, 'config.yaml');
}

function cleanConfig(dir: string) {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

function readConfigContent(path: string): Record<string, unknown> {
  return parseYaml(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

describe('Config writer functions', () => {
  beforeEach(() => {
    cleanConfig(TMP_DIR);
  });

  afterEach(() => {
    rmSync(TMP_DIR, { recursive: true, force: true });
  });

  describe('updateAppConfig (maxSteps)', () => {
    it('writes maxSteps to config', () => {
      updateAppConfig({ maxSteps: 500 }, { configPath: tmpPath() });
      const content = readConfigContent(tmpPath());
      expect(content.maxSteps).toBe(500);
    });

    it('preserves existing config fields', () => {
      writeFileSync(tmpPath(), 'maxStopContinuations: 5\n', 'utf8');
      updateAppConfig({ maxSteps: 300 }, { configPath: tmpPath() });
      const content = readConfigContent(tmpPath());
      expect(content.maxSteps).toBe(300);
      expect(content.maxStopContinuations).toBe(5);
    });
  });

  describe('updateAppConfig (maxStopContinuations)', () => {
    it('writes maxStopContinuations to config', () => {
      updateAppConfig({ maxStopContinuations: 10 }, { configPath: tmpPath() });
      const content = readConfigContent(tmpPath());
      expect(content.maxStopContinuations).toBe(10);
    });

    it('preserves existing config fields', () => {
      writeFileSync(tmpPath(), 'maxSteps: 100\n', 'utf8');
      updateAppConfig({ maxStopContinuations: 7 }, { configPath: tmpPath() });
      const content = readConfigContent(tmpPath());
      expect(content.maxStopContinuations).toBe(7);
      expect(content.maxSteps).toBe(100);
    });
  });

  describe('updateContextCompactionModel', () => {
    it('writes context.compactionModel to config', () => {
      updateContextCompactionModel('gpt-4o-mini', tmpPath());
      const content = readConfigContent(tmpPath());
      expect((content.context as Record<string, unknown>).compactionModel).toBe('gpt-4o-mini');
    });

    it('preserves other context fields', () => {
      writeFileSync(tmpPath(), 'context:\n  compactionModel: old-model\n', 'utf8');
      updateContextCompactionModel('new-model', tmpPath());
      const content = readConfigContent(tmpPath());
      expect((content.context as Record<string, unknown>).compactionModel).toBe('new-model');
    });
  });

  describe('updateMemoryModel', () => {
    it('writes memory.model to config', () => {
      updateMemoryModel('deepseek-v4-flash', tmpPath());
      const content = readConfigContent(tmpPath());
      expect((content.memory as Record<string, unknown>).model).toBe('deepseek-v4-flash');
    });

    it('preserves other memory fields', () => {
      writeFileSync(tmpPath(), 'memory:\n  enabled: true\n  model: old\n', 'utf8');
      updateMemoryModel('new', tmpPath());
      const content = readConfigContent(tmpPath());
      expect((content.memory as Record<string, unknown>).enabled).toBe(true);
      expect((content.memory as Record<string, unknown>).model).toBe('new');
    });
  });

  describe('round-trip: write then load', () => {
    it('loadConfig returns written maxSteps', () => {
      updateAppConfig({ maxSteps: 777 }, { configPath: tmpPath() });
      const cfg = loadConfig(tmpPath());
      expect(cfg.maxSteps).toBe(777);
    });

    it('loadConfig returns written memory.model', () => {
      updateMemoryModel('test-model', tmpPath());
      const cfg = loadConfig(tmpPath());
      expect(cfg.memory.model).toBe('test-model');
    });

    it('loadConfig returns written compactionModel', () => {
      updateContextCompactionModel('compactor', tmpPath());
      const cfg = loadConfig(tmpPath());
      expect(cfg.context.compactionModel).toBe('compactor');
    });

    it('updateTranscriptionConfig merges partial fields and preserves siblings', () => {
      updateTranscriptionConfig(
        {
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          apiKeyEnv: 'GLM_API_KEY',
          model: 'glm-asr-2512',
        },
        tmpPath()
      );
      updateTranscriptionConfig({ language: 'zh' }, tmpPath());
      const cfg = loadConfig(tmpPath());
      expect(cfg.transcription).toEqual({
        enabled: true,
        driver: 'openai-compatible',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        apiKeyEnv: 'GLM_API_KEY',
        model: 'glm-asr-2512',
        language: 'zh',
      });
    });

    it('loadConfig normalizes invalid transcription driver back to openai-compatible', () => {
      writeFileSync(
        tmpPath(),
        'transcription:\n  driver: invalid-driver\n  model: whisper-large-v3-turbo\n',
        'utf8'
      );
      const cfg = loadConfig(tmpPath());
      expect(cfg.transcription.driver).toBe('openai-compatible');
      expect(cfg.transcription.model).toBe('whisper-large-v3-turbo');
    });

    it('loadConfig resets non-object transcription section to defaults without throwing', () => {
      writeFileSync(tmpPath(), 'transcription: null\n', 'utf8');
      const cfg = loadConfig(tmpPath());
      expect(cfg.transcription).toEqual({
        enabled: true,
        driver: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKeyEnv: 'OPENAI_API_KEY',
        model: 'whisper-1',
        language: '',
      });
    });
  });

  describe('loadConfig boundary validation', () => {
    it('falls back to default maxSteps when config contains non-positive or non-integer values', () => {
      for (const invalid of ['0', '-5', '1.5', '9007199254740992', '"ten"']) {
        writeFileSync(tmpPath(), `maxSteps: ${invalid}\n`, 'utf8');
        expect(loadConfig(tmpPath()).maxSteps).toBe(DEFAULT_CONFIG.maxSteps);
      }
    });

    it('falls back to default maxStopContinuations when config contains negative or non-integer values', () => {
      for (const invalid of ['-1', '0.5', '9007199254740992', '"two"']) {
        writeFileSync(tmpPath(), `maxStopContinuations: ${invalid}\n`, 'utf8');
        expect(loadConfig(tmpPath()).maxStopContinuations).toBe(
          DEFAULT_CONFIG.maxStopContinuations
        );
      }
    });

    it('preserves minimum valid boundaries maxSteps=1 and maxStopContinuations=0', () => {
      writeFileSync(tmpPath(), 'maxSteps: 1\nmaxStopContinuations: 0\n', 'utf8');
      const cfg = loadConfig(tmpPath());
      expect(cfg.maxSteps).toBe(1);
      expect(cfg.maxStopContinuations).toBe(0);
    });
  });
});

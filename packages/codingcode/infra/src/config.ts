import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  ASK_BEFORE_EXEC_PERMISSION_MODE,
  getGlobalDir,
  isPermissionMode,
  type PermissionMode,
} from '@codingcode/util';

export interface ContextConfig {
  compactionModel: string;
}

export interface MemoryConfig {
  enabled: boolean;
  model: string;
  promptMaxBytes: number;
}

export interface ActiveModelConfig {
  model: string;
  apiKeyEnv: string;
}

export interface SubagentConfig {
  maxBackground: number;
}

export interface WebDeepSeekConfig {
  baseUrl: string;
  apiKeyEnv: string;
}

export interface WebTavilyConfig {
  baseUrl: string;
  apiKeyEnv: string;
}

export interface WebBraveConfig {
  baseUrl: string;
  apiKeyEnv: string;
}

export interface WebOpenAIConfig {
  baseUrl: string;
  apiKeyEnv: string;
  model: string;
}

export type WebSearchProviderId = 'auto' | 'openai' | 'deepseek' | 'tavily' | 'brave';

export interface WebConfig {
  searchProvider: WebSearchProviderId;
  fetchProvider: 'deepseek' | 'http';
  deepseek: WebDeepSeekConfig;
  tavily: WebTavilyConfig;
  brave: WebBraveConfig;
  openai: WebOpenAIConfig;
}

export interface AppConfig {
  maxSteps: number;
  maxStopContinuations: number;
  activeModel?: ActiveModelConfig;
  permissionMode: PermissionMode;
  context: ContextConfig;
  memory: MemoryConfig;
  subagent: SubagentConfig;
  web: WebConfig;
}

export interface AppConfigPatch {
  readonly maxSteps?: number;
  readonly maxStopContinuations?: number;
  readonly activeModel?: ActiveModelConfig;
  readonly permissionMode?: PermissionMode;
  readonly context?: Partial<ContextConfig>;
  readonly memory?: Partial<MemoryConfig>;
  readonly subagent?: Partial<SubagentConfig>;
  readonly web?: {
    readonly searchProvider?: WebConfig['searchProvider'];
    readonly fetchProvider?: WebConfig['fetchProvider'];
    readonly deepseek?: Partial<WebDeepSeekConfig>;
    readonly tavily?: Partial<WebTavilyConfig>;
    readonly brave?: Partial<WebBraveConfig>;
    readonly openai?: Partial<WebOpenAIConfig>;
  };
}

const DEFAULT_CONTEXT: ContextConfig = {
  compactionModel: '',
};

export const DEFAULT_MEMORY: MemoryConfig = {
  enabled: false,
  model: '',
  promptMaxBytes: 8192,
};

export const DEFAULT_SUBAGENT: SubagentConfig = {
  maxBackground: 4,
};

export const DEFAULT_WEB: WebConfig = {
  searchProvider: 'auto',
  fetchProvider: 'http',
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1/tools',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  tavily: {
    baseUrl: 'https://api.tavily.com',
    apiKeyEnv: 'TAVILY_API_KEY',
  },
  brave: {
    baseUrl: 'https://api.search.brave.com',
    apiKeyEnv: 'BRAVE_API_KEY',
  },
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    model: 'gpt-4o-mini',
  },
};

export const DEFAULT_CONFIG: AppConfig = {
  maxSteps: 200,
  maxStopContinuations: 2,
  permissionMode: ASK_BEFORE_EXEC_PERMISSION_MODE,
  context: DEFAULT_CONTEXT,
  memory: DEFAULT_MEMORY,
  subagent: DEFAULT_SUBAGENT,
  web: DEFAULT_WEB,
};

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function deepMergeRecord(
  base: Record<string, unknown>,
  override: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const key of Object.keys(override)) {
    const val = override[key];
    if (val === undefined) continue;
    const prev = result[key];
    result[key] = isRecord(val) && isRecord(prev) ? deepMergeRecord(prev, val) : val;
  }
  return result;
}

function readExistingConfig(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {};
  const parsed = parseYaml(readFileSync(configPath, 'utf8'));
  return isRecord(parsed) ? parsed : {};
}

function writeConfig(configPath: string, data: Record<string, unknown>): void {
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, stringifyYaml(data), 'utf8');
}

export function updateAppConfig(
  patch: AppConfigPatch,
  opts?: { readonly configPath?: string }
): void {
  const p = opts?.configPath ?? getUserConfigPath();
  const existing = readExistingConfig(p);
  const next = deepMergeRecord(existing, patch as unknown as Record<string, unknown>);
  writeConfig(p, next);
}

export function updateActiveModel(active: ActiveModelConfig, configPath?: string): void {
  updateAppConfig({ activeModel: active }, { configPath });
}

export function updatePermissionMode(permissionMode: PermissionMode, configPath?: string): void {
  updateAppConfig({ permissionMode }, { configPath });
}

export function updateMemoryEnabled(enabled: boolean, configPath?: string): void {
  updateAppConfig({ memory: { enabled } }, { configPath });
}

export function updateMemoryModel(model: string, configPath?: string): void {
  updateAppConfig({ memory: { model } }, { configPath });
}

export function updateContextCompactionModel(compactionModel: string, configPath?: string): void {
  updateAppConfig({ context: { compactionModel } }, { configPath });
}

export function isValidMaxSteps(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

export function isValidMaxStopContinuations(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function loadConfig(configPath?: string): AppConfig {
  const p = configPath ?? getUserConfigPath();
  if (!existsSync(p)) return DEFAULT_CONFIG;
  const raw = readExistingConfig(p);
  const merged = deepMergeRecord(
    DEFAULT_CONFIG as unknown as Record<string, unknown>,
    raw
  ) as unknown as AppConfig;
  if (!isPermissionMode(merged.permissionMode)) {
    merged.permissionMode = ASK_BEFORE_EXEC_PERMISSION_MODE;
  }
  if (!isValidMaxSteps(merged.maxSteps)) {
    merged.maxSteps = DEFAULT_CONFIG.maxSteps;
  }
  if (!isValidMaxStopContinuations(merged.maxStopContinuations)) {
    merged.maxStopContinuations = DEFAULT_CONFIG.maxStopContinuations;
  }
  return merged;
}

export function getUserConfigPath(): string {
  return join(getGlobalDir(), 'config.yaml');
}

export function ensureUserConfig(): void {
  const p = getUserConfigPath();
  if (existsSync(p)) return;
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, stringifyYaml(DEFAULT_CONFIG), 'utf8');
}

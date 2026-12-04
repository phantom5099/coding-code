import { useState, useEffect } from 'react';
import {
  getTranscriptionConfig,
  updateTranscriptionConfig,
  type TranscriptionConfigView,
  type TranscriptionDriver,
  type UpdateTranscriptionConfigInput,
} from '../lib/core-api';
import Toggle from './Toggle';

interface ProviderPreset {
  readonly label: string;
  readonly driver: TranscriptionDriver;
  readonly baseUrl: string;
  readonly apiKeyEnv: string;
  readonly model: string;
}

const DRIVER_DEFAULTS: Readonly<
  Record<TranscriptionDriver, { baseUrl: string; apiKeyEnv: string; model: string }>
> = {
  'openai-compatible': {
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    model: 'whisper-1',
  },
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1/tools',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    model: '',
  },
  mimo: {
    baseUrl: 'https://api.xiaomimimo.com/v1',
    apiKeyEnv: 'MIMO_API_KEY',
    model: 'mimo-v2.5-asr',
  },
};

const PRESETS: readonly ProviderPreset[] = [
  {
    label: 'DeepSeek ASR',
    driver: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1/tools',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    model: '',
  },
  {
    label: '小米 MiMo ASR',
    driver: 'mimo',
    baseUrl: 'https://api.xiaomimimo.com/v1',
    apiKeyEnv: 'MIMO_API_KEY',
    model: 'mimo-v2.5-asr',
  },
  {
    label: '小米 MiMo (Token Plan)',
    driver: 'mimo',
    baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
    apiKeyEnv: 'MIMO_API_KEY',
    model: 'mimo-v2.5-asr',
  },
  {
    label: 'OpenAI Whisper',
    driver: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    model: 'whisper-1',
  },
  {
    label: '智谱 GLM-ASR',
    driver: 'openai-compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnv: 'GLM_API_KEY',
    model: 'glm-asr-2512',
  },
  {
    label: '硅基流动 SenseVoice',
    driver: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
    model: 'FunAudioLLM/SenseVoiceSmall',
  },
  {
    label: 'Groq Whisper Turbo',
    driver: 'openai-compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnv: 'GROQ_API_KEY',
    model: 'whisper-large-v3-turbo',
  },
];

const DRIVER_OPTIONS: ReadonlyArray<{ value: TranscriptionDriver; label: string }> = [
  { value: 'openai-compatible', label: 'OpenAI Audio 兼容 (/audio/transcriptions)' },
  { value: 'deepseek', label: 'DeepSeek Tools ASR (/v1/tools/asr)' },
  { value: 'mimo', label: '小米 MiMo ASR (/chat/completions input_audio)' },
];

const textInputCls =
  'w-[280px] bg-[var(--bg-hover)] border border-[var(--border-hover)] text-[var(--text-title)] px-3 py-2 rounded text-[13px] focus:outline-none focus:ring-1 focus:ring-[var(--accent-primary)]';

export default function TranscriptionPanel() {
  const [config, setConfig] = useState<TranscriptionConfigView | null>(null);
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKeyEnv, setApiKeyEnv] = useState('');
  const [model, setModel] = useState('');
  const [language, setLanguage] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const syncState = (cfg: TranscriptionConfigView) => {
    setConfig(cfg);
    setBaseUrl(cfg.baseUrl);
    setApiKeyEnv(cfg.apiKeyEnv);
    setModel(cfg.model);
    setLanguage(cfg.language);
  };

  useEffect(() => {
    (async () => {
      setLoading(true);
      try {
        const cfg = await getTranscriptionConfig();
        syncState(cfg);
      } catch (e) {
        setError(e instanceof Error ? e.message : '读取语音配置失败');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const applyPatch = async (patch: UpdateTranscriptionConfigInput) => {
    setError(null);
    try {
      const updated = await updateTranscriptionConfig(patch);
      syncState(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存语音配置失败');
    }
  };

  if (loading) {
    return <div className="px-6 py-8 text-[14px] text-[var(--text-disabled)]">加载中…</div>;
  }

  const enabled = config?.enabled ?? true;
  const driver: TranscriptionDriver = config?.driver ?? 'openai-compatible';

  const baseUrlHint =
    driver === 'deepseek'
      ? 'DeepSeek Tools 接口根路径（如 https://api.deepseek.com/v1/tools，自动调用 /asr）'
      : driver === 'mimo'
        ? '小米 MiMo 接口根路径（开放平台 https://api.xiaomimimo.com/v1；Token Plan 可填 https://token-plan-cn.xiaomimimo.com/v1）'
        : '兼容 OpenAI /audio/transcriptions 协议的服务端根路径';

  const baseUrlPlaceholder =
    driver === 'deepseek'
      ? 'https://api.deepseek.com/v1/tools'
      : driver === 'mimo'
        ? 'https://api.xiaomimimo.com/v1'
        : 'https://api.openai.com/v1';

  return (
    <div className="px-6 py-5">
      <div className="text-[14px] text-[var(--text-title)] mb-3">语音输入（Speech-to-Text）</div>
      {error && (
        <div className="mb-3 px-3 py-2 rounded-lg bg-[var(--bg-card)] border border-[var(--accent-danger)]/40 text-[12px] text-[var(--accent-danger)]">
          {error}
        </div>
      )}

      <div className="space-y-2">
        <div className="px-4 py-3.5 rounded-xl bg-[var(--bg-card)] border border-[var(--border-card)] flex items-center justify-between">
          <div>
            <div className="text-[14px] text-[var(--text-title)]">启用输入框语音转文字</div>
            <div className="text-[12px] text-[var(--text-placeholder)] mt-0.5">
              在消息输入框展示麦克风按钮，录音转写为可编辑纯文本，不绑定对话主模型
            </div>
          </div>
          <Toggle
            checked={enabled}
            onChange={(next) => {
              void applyPatch({ enabled: next });
            }}
          />
        </div>

        <div className="px-4 py-3.5 rounded-xl bg-[var(--bg-card)] border border-[var(--border-card)]">
          <div className="text-[13px] text-[var(--text-title)] mb-2">常用服务商快速填充</div>
          <div className="flex flex-wrap gap-2">
            {PRESETS.map((preset) => {
              const active =
                config?.driver === preset.driver &&
                config?.baseUrl === preset.baseUrl &&
                (preset.driver === 'deepseek' || config?.model === preset.model);
              return (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => {
                    void applyPatch({
                      driver: preset.driver,
                      baseUrl: preset.baseUrl,
                      apiKeyEnv: preset.apiKeyEnv,
                      model: preset.model,
                    });
                  }}
                  className={`px-3 py-1.5 rounded-lg text-[12px] border transition-colors ${
                    active
                      ? 'bg-[var(--bg-selected)] text-[var(--accent-primary)] border-[var(--accent-primary)]/40'
                      : 'bg-[var(--bg-hover)] text-[var(--text-secondary)] border-[var(--border-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="px-4 py-3.5 rounded-xl bg-[var(--bg-card)] border border-[var(--border-card)] flex items-center justify-between gap-4">
          <div>
            <div className="text-[14px] text-[var(--text-title)]">协议驱动（Driver）</div>
            <div className="text-[12px] text-[var(--text-placeholder)] mt-0.5">
              按服务商接口协议选择对应的语音转写驱动
            </div>
          </div>
          <select
            value={driver}
            onChange={(e) => {
              const nextDriver = e.target.value as TranscriptionDriver;
              if (nextDriver === driver) return;
              const defaults = DRIVER_DEFAULTS[nextDriver];
              void applyPatch({
                driver: nextDriver,
                baseUrl: defaults.baseUrl,
                apiKeyEnv: defaults.apiKeyEnv,
                model: defaults.model,
              });
            }}
            className={textInputCls}
          >
            {DRIVER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="px-4 py-3.5 rounded-xl bg-[var(--bg-card)] border border-[var(--border-card)] flex items-center justify-between gap-4">
          <div>
            <div className="text-[14px] text-[var(--text-title)]">接口基础地址（Base URL）</div>
            <div className="text-[12px] text-[var(--text-placeholder)] mt-0.5">{baseUrlHint}</div>
          </div>
          <input
            type="text"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            onBlur={() => {
              const trimmed = baseUrl.trim();
              if (!trimmed) {
                if (config) setBaseUrl(config.baseUrl);
                return;
              }
              if (trimmed !== config?.baseUrl) {
                void applyPatch({ baseUrl: trimmed });
              }
            }}
            placeholder={baseUrlPlaceholder}
            className={textInputCls}
          />
        </div>

        <div className="px-4 py-3.5 rounded-xl bg-[var(--bg-card)] border border-[var(--border-card)] flex items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-[14px] text-[var(--text-title)]">API Key 环境变量名</span>
              {config && (
                <span
                  className={`px-1.5 py-0.5 rounded text-[11px] ${
                    config.apiKeyConfigured
                      ? 'bg-[var(--accent-success)]/15 text-[var(--accent-success)]'
                      : 'bg-[var(--accent-danger)]/15 text-[var(--accent-danger)]'
                  }`}
                >
                  {config.apiKeyConfigured ? '已就绪' : '未检测到环境变量'}
                </span>
              )}
            </div>
            <div className="text-[12px] text-[var(--text-placeholder)] mt-0.5">
              服务端从系统环境变量读取对应密钥，密钥不进入前端进程
            </div>
          </div>
          <input
            type="text"
            value={apiKeyEnv}
            onChange={(e) => setApiKeyEnv(e.target.value)}
            onBlur={() => {
              const trimmed = apiKeyEnv.trim();
              if (!trimmed) {
                if (config) setApiKeyEnv(config.apiKeyEnv);
                return;
              }
              if (trimmed !== config?.apiKeyEnv) {
                void applyPatch({ apiKeyEnv: trimmed });
              }
            }}
            placeholder={
              driver === 'deepseek'
                ? 'DEEPSEEK_API_KEY'
                : driver === 'mimo'
                  ? 'MIMO_API_KEY'
                  : 'OPENAI_API_KEY'
            }
            className={textInputCls}
          />
        </div>

        {driver === 'deepseek' ? (
          <div className="px-4 py-3 rounded-xl bg-[var(--bg-card)] border border-[var(--border-card)] text-[12px] text-[var(--text-placeholder)]">
            DeepSeek `/v1/tools/asr` 为单一内置语音识别端点，无需配置模型名称，自动识别中、英、粤、日、韩等语言（单次音频上限 8 MiB）。
          </div>
        ) : (
          <>
            <div className="px-4 py-3.5 rounded-xl bg-[var(--bg-card)] border border-[var(--border-card)] flex items-center justify-between gap-4">
              <div>
                <div className="text-[14px] text-[var(--text-title)]">转写模型名称</div>
                <div className="text-[12px] text-[var(--text-placeholder)] mt-0.5">
                  {driver === 'mimo'
                    ? '默认使用专用语音识别模型 mimo-v2.5-asr'
                    : '如 whisper-1、glm-asr-2512、FunAudioLLM/SenseVoiceSmall'}
                </div>
              </div>
              <input
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                onBlur={() => {
                  const trimmed = model.trim();
                  if (!trimmed) {
                    if (config) setModel(config.model);
                    return;
                  }
                  if (trimmed !== config?.model) {
                    void applyPatch({ model: trimmed });
                  }
                }}
                placeholder={driver === 'mimo' ? 'mimo-v2.5-asr' : 'whisper-1'}
                className={textInputCls}
              />
            </div>

            <div className="px-4 py-3.5 rounded-xl bg-[var(--bg-card)] border border-[var(--border-card)] flex items-center justify-between gap-4">
              <div>
                <div className="text-[14px] text-[var(--text-title)]">识别语言（可选）</div>
                <div className="text-[12px] text-[var(--text-placeholder)] mt-0.5">
                  {driver === 'mimo'
                    ? '留空自动识别（auto）；可填 zh 或 en'
                    : '留空则自动识别中英文混说；可填 ISO-639-1 代码如 zh 或 en'}
                </div>
              </div>
              <input
                type="text"
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
                onBlur={() => {
                  const trimmed = language.trim();
                  if (trimmed !== (config?.language ?? '')) {
                    void applyPatch({ language: trimmed });
                  }
                }}
                placeholder="自动识别"
                className={textInputCls}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

import { createHash } from 'node:crypto';
import {
  jsonSchema,
  type AssistantContent,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolResultPart,
  type ToolSet,
  type UserContent,
} from 'ai';
import {
  mediaKindOf,
  textOf,
  type ResolvedContentPart,
  type ResolvedMessage,
  type TokenUsage,
  type ToolDescription,
} from '../types.js';

const WIRE_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface ToolNameCodec {
  toWire(canonicalName: string): string;
  fromWire(wireName: string): string;
}

// OpenAI / DeepSeek 要求 function.name 满足 ^[a-zA-Z0-9_-]{1,64}$，在协议边界对 `<server>:<tool>` 做双向无损映射
export function createToolNameCodec(
  tools?: readonly ToolDescription[],
  messages?: readonly ResolvedMessage[]
): ToolNameCodec {
  const canonicalToWire = new Map<string, string>();
  const wireToCanonical = new Map<string, string>();

  const register = (canonical: string): string => {
    if (!canonical) return canonical;
    const existing = canonicalToWire.get(canonical);
    if (existing) return existing;

    let candidate = WIRE_TOOL_NAME_RE.test(canonical)
      ? canonical
      : canonical
          .replace(/:/g, '__')
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .replace(/^_+|_+$/g, '') || 'tool';

    if (
      candidate.length > 64 ||
      (wireToCanonical.has(candidate) && wireToCanonical.get(candidate) !== canonical)
    ) {
      const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 8);
      const prefix = candidate.slice(0, 55).replace(/_+$/, '') || 'tool';
      candidate = `${prefix}_${hash}`;
    }

    canonicalToWire.set(canonical, candidate);
    wireToCanonical.set(candidate, canonical);
    return candidate;
  };

  for (const t of tools ?? []) register(t.name);
  for (const m of messages ?? []) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc.name) register(tc.name);
      }
    } else if (m.role === 'tool' && m.tool_name) {
      register(m.tool_name);
    }
  }

  return {
    toWire: (canonicalName) => register(canonicalName),
    fromWire: (wireName) => wireToCanonical.get(wireName) ?? wireName,
  };
}

export interface ConvertMessagesOptions {
  readonly vision?: boolean;
  readonly toolNameCodec?: ToolNameCodec;
}

function extractBase64(dataUrl: string): string {
  const comma = dataUrl.indexOf(',');
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

function buildToolOutput(
  content: readonly ResolvedContentPart[],
  status: 'ok' | 'error' | 'denied' | undefined,
  vision: boolean
): ToolResultPart['output'] {
  if (status === 'denied') {
    return { type: 'execution-denied', reason: textOf(content) };
  }
  if (status === 'error') {
    return { type: 'error-text', value: textOf(content) };
  }

  const hasMedia = content.some((p) => p.type === 'media');
  if (!hasMedia) {
    return { type: 'text', value: textOf(content) };
  }

  if (!vision) {
    const degraded = content
      .map((p) =>
        p.type === 'text'
          ? p.text
          : `[media (${p.mimeType}${p.filename ? `, ${p.filename}` : ''}) omitted: active model does not support vision]`
      )
      .join('\n');
    return { type: 'text', value: degraded };
  }

  return {
    type: 'content',
    value: content.map((p) => {
      if (p.type === 'text') return { type: 'text' as const, text: p.text };
      const data = extractBase64(p.dataUrl);
      if (mediaKindOf(p.mimeType) === 'image') {
        return { type: 'image-data' as const, data, mediaType: p.mimeType };
      }
      return {
        type: 'file-data' as const,
        data,
        mediaType: p.mimeType,
        ...(p.filename ? { filename: p.filename } : {}),
      };
    }),
  };
}

export function convertMessages(
  messages: ResolvedMessage[],
  opts?: ConvertMessagesOptions
): ModelMessage[] {
  const vision = opts?.vision ?? true;
  const codec = opts?.toolNameCodec;
  const toWire = (name: string) => (codec ? codec.toWire(name) : name);
  return messages.map((m): ModelMessage => {
    switch (m.role) {
      case 'assistant': {
        const content: Exclude<AssistantContent, string> = [];
        if (m.reasoning?.displayText) {
          content.push({
            type: 'reasoning',
            text: m.reasoning.replayData?.value ?? m.reasoning.displayText,
          });
        }
        content.push({ type: 'text', text: textOf(m.content) });
        if (m.tool_calls && Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            content.push({
              type: 'tool-call',
              toolCallId: tc.id ?? 'unknown',
              toolName: toWire(tc.name ?? 'unknown'),
              input: tc.arguments ?? {},
            });
          }
        }
        return { role: 'assistant', content };
      }
      case 'tool':
        if (m.tool_call_id) {
          return {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: m.tool_call_id,
                toolName: toWire(m.tool_name || ''),
                output: buildToolOutput(m.content, m.status, vision),
              },
            ],
          };
        }
        return { role: 'user', content: textOf(m.content) };
      case 'system':
        return { role: 'system', content: textOf(m.content) };
      case 'user': {
        const parts: Exclude<UserContent, string> = [];
        for (const p of m.content) {
          if (p.type === 'text') {
            parts.push({ type: 'text', text: p.text });
            continue;
          }
          parts.push({
            type: 'file',
            data: p.dataUrl,
            mediaType: p.mimeType,
            filename: p.filename,
          });
        }
        return { role: 'user', content: parts };
      }
    }
  });
}

export interface ConvertToolsOptions {
  readonly allowStrict?: boolean;
  readonly toolNameCodec?: ToolNameCodec;
}

export function convertTools(
  tools?: readonly ToolDescription[],
  opts?: ConvertToolsOptions
): ToolSet | undefined {
  if (!tools || tools.length === 0) return undefined;
  const allowStrict = opts?.allowStrict ?? true;
  const codec = opts?.toolNameCodec;
  const result: ToolSet = {};
  for (const t of tools) {
    const wireName = codec ? codec.toWire(t.name) : t.name;
    result[wireName] = {
      description: t.description,
      inputSchema: jsonSchema(t.parameters),
      ...(allowStrict && t.strict !== undefined ? { strict: t.strict } : {}),
    };
  }
  return result;
}

/** SDK v6 的 inputTokens 已含 cached，此处不做减法：prompt 同时充当上下文占用 */
export function toTokenUsage(u: LanguageModelUsage): TokenUsage {
  const reasoningTokens = u.outputTokenDetails?.reasoningTokens ?? u.reasoningTokens;
  return {
    prompt: u.inputTokens ?? 0,
    completion: u.outputTokens ?? 0,
    total: u.totalTokens ?? 0,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

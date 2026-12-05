import { generateText, streamText, stepCountIs } from 'ai';
import type { LanguageModelV3, SharedV3ProviderOptions } from '@ai-sdk/provider';
import { Effect } from 'effect';
import type { AgentError } from '@codingcode/util';
import { mapLlmError } from '../errors.js';
import type {
  LLMClient,
  LLMRequest,
  LLMResponse,
  LLMStreamPart,
  ToolDescription,
} from '../types.js';
import type { SelectableModel } from '../catalog.js';
import {
  convertMessages,
  convertTools,
  createToolNameCodec,
  toTokenUsage,
} from './shared.js';

function reasoningOptions(
  req: LLMRequest,
  entry: SelectableModel
): SharedV3ProviderOptions | undefined {
  const capability = entry.capabilities.reasoning;
  if (!capability?.supported) return undefined;
  const mode = req.reasoning?.mode;
  const level = req.reasoning?.level ?? capability.defaultLevel;
  const thinkingType = mode === 'disabled' ? 'disabled' : mode === 'auto' ? 'adaptive' : 'enabled';
  return {
    deepseek: {
      thinking: { type: thinkingType },
      ...(level ? { reasoningEffort: level } : {}),
    },
  };
}

// @ai-sdk/deepseek 仅在 /beta 地址且请求内全部工具均支持 strict 时允许下发 strict: true
function supportsDeepSeekStrictTools(
  baseUrl: string,
  tools?: readonly ToolDescription[]
): boolean {
  if (!baseUrl.replace(/\/+$/, '').endsWith('/beta')) return false;
  return Boolean(tools && tools.length > 0 && tools.every((t) => t.strict === true));
}

export class DeepSeekProvider implements LLMClient {
  constructor(
    private model: LanguageModelV3,
    private entry: SelectableModel
  ) {}

  get modelInfo() {
    return {
      provider: this.entry.provider,
      model: this.entry.model,
      maxTokens: this.entry.context_window,
      supportsToolCalling: true,
      supportsStreaming: true,
    };
  }

  complete(req: LLMRequest): Effect.Effect<LLMResponse, AgentError> {
    return Effect.tryPromise({
      try: async () => {
        const allowStrict = supportsDeepSeekStrictTools(this.entry.base_url, req.tools);
        const toolNameCodec = createToolNameCodec(req.tools, req.messages);
        const result = await generateText({
          model: this.model,
          system: req.system,
          messages: convertMessages(req.messages, {
            vision: this.entry.capabilities.vision,
            toolNameCodec,
          }),
          tools: convertTools(req.tools, { allowStrict, toolNameCodec }),
          providerOptions: reasoningOptions(req, this.entry),
          stopWhen: req.maxSteps ? stepCountIs(req.maxSteps) : undefined,
          abortSignal: req.signal,
        });

        return {
          content: result.text,
          reasoning:
            typeof result.reasoning === 'string' && result.reasoning
              ? {
                  displayText: result.reasoning,
                  provider: this.entry.provider,
                  replayData: { kind: 'full_text', value: result.reasoning },
                }
              : undefined,
          toolCalls:
            result.toolCalls.length > 0
              ? result.toolCalls.map((tc) => ({
                  id: tc.toolCallId,
                  name: toolNameCodec.fromWire(tc.toolName),
                  arguments: (tc.input ?? {}) as Record<string, unknown>,
                }))
              : undefined,
          usage: toTokenUsage(result.usage),
        };
      },
      catch: (e) => mapLlmError('deepseek', e),
    });
  }

  completeStream(req: LLMRequest): AsyncIterable<LLMStreamPart> {
    const providerName = this.entry.provider;
    const allowStrict = supportsDeepSeekStrictTools(this.entry.base_url, req.tools);
    const toolNameCodec = createToolNameCodec(req.tools, req.messages);
    const result = streamText({
      model: this.model,
      system: req.system,
      messages: convertMessages(req.messages, {
        vision: this.entry.capabilities.vision,
        toolNameCodec,
      }),
      tools: convertTools(req.tools, { allowStrict, toolNameCodec }),
      providerOptions: reasoningOptions(req, this.entry),
      stopWhen: req.maxSteps ? stepCountIs(req.maxSteps) : undefined,
      abortSignal: req.signal,
    });

    return (async function* () {
      for await (const part of result.fullStream) {
        switch (part.type) {
          case 'reasoning-delta':
            yield { type: 'reasoning', text: part.text, provider: providerName };
            break;
          case 'text-delta':
            yield { type: 'text', text: part.text };
            break;
          case 'tool-call':
            yield {
              type: 'tool_call',
              id: part.toolCallId,
              name: toolNameCodec.fromWire(part.toolName),
              arguments: (part.input ?? {}) as Record<string, unknown>,
            };
            break;
          case 'finish':
            yield { type: 'end', usage: toTokenUsage(part.totalUsage) };
            break;
          case 'error':
            throw mapLlmError('deepseek', part.error);
        }
      }
    })();
  }
}

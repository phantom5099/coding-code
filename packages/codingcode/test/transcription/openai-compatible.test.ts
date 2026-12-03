import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Effect, Fiber } from 'effect';
import { AgentError } from '@codingcode/util';
import type { TranscriptionConfig } from '@codingcode/infra';
import {
  MAX_TRANSCRIPTION_BYTES,
  TranscriptionService,
  createOpenAICompatibleTranscriptionProvider,
  makeTranscriptionLayer,
  resolveTranscriptionProvider,
} from '@codingcode/transcription';

const ENV_KEY = 'TEST_STT_API_KEY_9912';

function makeConfig(overrides: Partial<TranscriptionConfig> = {}): TranscriptionConfig {
  return {
    enabled: true,
    driver: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1/',
    apiKeyEnv: ENV_KEY,
    model: 'whisper-1',
    language: 'zh',
    ...overrides,
  };
}

async function runLeft(effect: Effect.Effect<unknown, AgentError>): Promise<AgentError> {
  const either = await Effect.runPromise(Effect.either(effect));
  if (either._tag !== 'Left') {
    throw new Error('Expected Effect failure');
  }
  return either.left;
}

describe('OpenAI-compatible transcription provider', () => {
  beforeEach(() => {
    process.env[ENV_KEY] = 'sk-test-secret';
  });

  afterEach(() => {
    delete process.env[ENV_KEY];
    vi.restoreAllMocks();
  });

  it('sends multipart form fields and returns trimmed transcript metadata', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ text: '  重构 AgentWorkspace 组件  ', language: 'zh', duration: 2.4 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const provider = createOpenAICompatibleTranscriptionProvider(makeConfig());
    const result = await Effect.runPromise(
      provider.transcribe({
        audio: new Uint8Array([1, 2, 3, 4]),
        mimeType: 'audio/wav',
        filename: 'clip.wav',
        language: 'en',
        prompt: 'AgentWorkspace',
      })
    );

    const call = fetchSpy.mock.calls[0]!;
    const capturedUrl = String(call[0]);
    const capturedAuth = new Headers(call[1]?.headers).get('authorization');
    const capturedForm = call[1]?.body as FormData;

    expect(capturedUrl).toBe('https://api.example.com/v1/audio/transcriptions');
    expect(capturedAuth).toBe('Bearer sk-test-secret');
    expect(capturedForm.get('model')).toBe('whisper-1');
    expect(capturedForm.get('language')).toBe('en');
    expect(capturedForm.get('prompt')).toBe('AgentWorkspace');
    const uploaded = capturedForm.get('file') as File;
    expect(uploaded.name).toBe('clip.wav');
    expect(uploaded.size).toBe(4);
    expect(result).toEqual({
      text: '重构 AgentWorkspace 组件',
      language: 'zh',
      durationInSeconds: 2.4,
    });
  });

  it('uses config language when request language is omitted', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ text: 'ok' }), { status: 200 }));

    const provider = createOpenAICompatibleTranscriptionProvider(makeConfig({ language: 'ja' }));
    await Effect.runPromise(
      provider.transcribe({
        audio: new Uint8Array([9, 8]),
        mimeType: 'audio/wav',
      })
    );

    const capturedForm = fetchSpy.mock.calls[0]![1]?.body as FormData;
    expect(capturedForm.get('language')).toBe('ja');
    expect(capturedForm.get('prompt')).toBeNull();
  });

  it('fails with CONFIG_MISSING without calling fetch when API key env var is unset', async () => {
    delete process.env[ENV_KEY];
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const provider = createOpenAICompatibleTranscriptionProvider(makeConfig());
    const err = await runLeft(
      provider.transcribe({
        audio: new Uint8Array([1, 2]),
        mimeType: 'audio/wav',
      })
    );

    expect(err.code).toBe('CONFIG_MISSING');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails with CONFIG_INVALID when apiKeyEnv is not a valid env identifier', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const provider = createOpenAICompatibleTranscriptionProvider(
      makeConfig({ apiKeyEnv: 'sk-raw-secret-key' })
    );

    const err = await runLeft(
      provider.transcribe({ audio: new Uint8Array([1]), mimeType: 'audio/wav' })
    );

    expect(err.code).toBe('CONFIG_INVALID');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails with CONFIG_INVALID when baseUrl uses unsupported protocol', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const provider = createOpenAICompatibleTranscriptionProvider(
      makeConfig({ baseUrl: 'ftp://api.example.com/v1' })
    );

    const err = await runLeft(
      provider.transcribe({ audio: new Uint8Array([1]), mimeType: 'audio/wav' })
    );

    expect(err.code).toBe('CONFIG_INVALID');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails with CONFIG_INVALID when baseUrl contains embedded credentials', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const provider = createOpenAICompatibleTranscriptionProvider(
      makeConfig({ baseUrl: 'https://user:pass@api.example.com/v1' })
    );

    const err = await runLeft(
      provider.transcribe({ audio: new Uint8Array([1]), mimeType: 'audio/wav' })
    );

    expect(err.code).toBe('CONFIG_INVALID');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails with INVALID_INPUT when audio payload is empty', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const provider = createOpenAICompatibleTranscriptionProvider(makeConfig());

    const err = await runLeft(
      provider.transcribe({ audio: new Uint8Array(0), mimeType: 'audio/wav' })
    );

    expect(err.code).toBe('INVALID_INPUT');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails with INVALID_INPUT when audio payload exceeds MAX_TRANSCRIPTION_BYTES', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const provider = createOpenAICompatibleTranscriptionProvider(makeConfig());

    const err = await runLeft(
      provider.transcribe({
        audio: new Uint8Array(MAX_TRANSCRIPTION_BYTES + 1),
        mimeType: 'audio/wav',
      })
    );

    expect(err.code).toBe('INVALID_INPUT');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    { status: 401, expectedCode: 'CONFIG_INVALID' },
    { status: 429, expectedCode: 'LLM_RATE_LIMITED' },
    { status: 400, expectedCode: 'INVALID_INPUT' },
    { status: 502, expectedCode: 'LLM_FAILED' },
  ] as const)('maps HTTP $status response to $expectedCode', async ({ status, expectedCode }) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'upstream error' } }), { status })
    );

    const provider = createOpenAICompatibleTranscriptionProvider(makeConfig());
    const err = await runLeft(
      provider.transcribe({ audio: new Uint8Array([1, 2]), mimeType: 'audio/wav' })
    );

    expect(err.code).toBe(expectedCode);
  });

  it('maps caller AbortSignal cancellation to AGENT_ABORTED', async () => {
    const controller = new AbortController();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const provider = createOpenAICompatibleTranscriptionProvider(makeConfig());
    const pending = runLeft(
      provider.transcribe({
        audio: new Uint8Array([1, 2]),
        mimeType: 'audio/wav',
        signal: controller.signal,
      })
    );
    controller.abort();

    const err = await pending;
    expect(err.code).toBe('AGENT_ABORTED');
  });

  it('aborts underlying fetch immediately when Effect fiber is interrupted', async () => {
    const state = { aborted: false };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          state.aborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const provider = createOpenAICompatibleTranscriptionProvider(makeConfig());
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          provider.transcribe({
            audio: new Uint8Array([1, 2]),
            mimeType: 'audio/wav',
          })
        );
        yield* Effect.yieldNow();
        yield* Fiber.interrupt(fiber);
      })
    );

    expect(state.aborted).toBe(true);
  });

  it('rejects disabled config in resolveTranscriptionProvider', async () => {
    const disabledErr = await runLeft(resolveTranscriptionProvider(makeConfig({ enabled: false })));
    expect(disabledErr.code).toBe('CONFIG_INVALID');
  });

  it('delegates to injected custom provider factory in makeTranscriptionLayer without reading host disk', async () => {
    const customLayer = makeTranscriptionLayer(
      () =>
        Effect.succeed({
          id: 'mock-local-onnx',
          transcribe: (req) =>
            Effect.succeed({
              text: `bytes:${req.audio.byteLength}`,
            }),
        }),
      () => makeConfig()
    );

    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* TranscriptionService;
        return yield* svc.transcribe({
          audio: new Uint8Array([10, 20, 30]),
          mimeType: 'audio/wav',
        });
      }).pipe(Effect.provide(customLayer))
    );

    expect(out).toEqual({ text: 'bytes:3' });
  });
});

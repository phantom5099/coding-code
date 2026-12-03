import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Effect, Layer, ManagedRuntime } from 'effect';

let testConfigDir = '';

vi.mock('@codingcode/infra', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@codingcode/infra');
  return {
    ...actual,
    getUserConfigPath: () => join(testConfigDir, 'config.yaml'),
    loadConfig: (configPath?: string) =>
      actual.loadConfig(configPath ?? join(testConfigDir, 'config.yaml')),
    updateTranscriptionConfig: (
      patch: Parameters<typeof actual.updateTranscriptionConfig>[0],
      configPath?: string
    ) => actual.updateTranscriptionConfig(patch, configPath ?? join(testConfigDir, 'config.yaml')),
  };
});

import { createServer } from '@codingcode/http';
import {
  MAX_TRANSCRIPTION_BYTES,
  TranscriptionService,
  type TranscriptionRequest,
} from '@codingcode/transcription';

function makeWavHeaderBytes(): Uint8Array {
  const buf = new ArrayBuffer(46);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 38, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, 2, true);
  view.setInt16(44, 1024, true);
  return new Uint8Array(buf);
}

describe('transcription HTTP routes', () => {
  const ENV_NAME = 'TEST_ROUTE_STT_KEY_8821';
  const state: { capturedReq: TranscriptionRequest | null } = { capturedReq: null };

  const MockTranscriptionLayer = Layer.succeed(TranscriptionService, {
    transcribe: (req) =>
      Effect.sync(() => {
        state.capturedReq = req;
        return { text: '语音转写结果', language: 'zh', durationInSeconds: 1.2 };
      }),
  });

  const rt = ManagedRuntime.make(MockTranscriptionLayer);

  beforeEach(() => {
    testConfigDir = mkdtempSync(join(tmpdir(), 'cc-stt-route-'));
    state.capturedReq = null;
    delete process.env[ENV_NAME];
  });

  afterEach(() => {
    delete process.env[ENV_NAME];
    if (testConfigDir) {
      rmSync(testConfigDir, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await rt.dispose();
  });

  it('POST /api/audio/transcriptions sniffs WAV magic bytes and forwards audio and metadata to TranscriptionService', async () => {
    const app = await createServer(rt);
    const wav = makeWavHeaderBytes();
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(wav)], { type: 'application/octet-stream' }),
      'voice.bin'
    );
    form.append('language', 'zh');
    form.append('prompt', 'useVoiceDictation');

    const res = await app.request('/api/audio/transcriptions', {
      method: 'POST',
      body: form,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      text: '语音转写结果',
      language: 'zh',
      durationInSeconds: 1.2,
    });
    expect(state.capturedReq?.mimeType).toBe('audio/wav');
    expect(state.capturedReq?.filename).toBe('voice.bin');
    expect(state.capturedReq?.language).toBe('zh');
    expect(state.capturedReq?.prompt).toBe('useVoiceDictation');
    expect(state.capturedReq?.audio.byteLength).toBe(wav.byteLength);
  });

  it('POST /api/audio/transcriptions rejects missing file field with 400 INVALID_INPUT', async () => {
    const app = await createServer(rt);
    const res = await app.request('/api/audio/transcriptions', {
      method: 'POST',
      body: new FormData(),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');
    expect(state.capturedReq).toBeNull();
  });

  it('POST /api/audio/transcriptions rejects PNG bytes even when client spoofs type as audio/wav', async () => {
    const app = await createServer(rt);
    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const form = new FormData();
    form.append('file', new Blob([pngHeader], { type: 'audio/wav' }), 'spoof.wav');

    const res = await app.request('/api/audio/transcriptions', {
      method: 'POST',
      body: form,
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');
    expect(state.capturedReq).toBeNull();
  });

  it('POST /api/audio/transcriptions rejects oversized Content-Length before reading form body', async () => {
    const app = await createServer(rt);
    const res = await app.request('/api/audio/transcriptions', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=----test',
        'content-length': String(MAX_TRANSCRIPTION_BYTES + 128 * 1024),
      },
      body: '------test--',
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');
    expect(state.capturedReq).toBeNull();
  });

  it('GET and PUT /api/settings/transcription persist config and reflect apiKeyConfigured status', async () => {
    const app = await createServer(rt);

    const putRes = await app.request('/api/settings/transcription', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: false,
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        apiKeyEnv: ENV_NAME,
        model: 'glm-asr-2512',
        language: 'zh',
      }),
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toEqual({
      enabled: false,
      driver: 'openai-compatible',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiKeyEnv: ENV_NAME,
      model: 'glm-asr-2512',
      language: 'zh',
      apiKeyConfigured: false,
    });

    process.env[ENV_NAME] = 'glm-secret';
    const getRes = await app.request('/api/settings/transcription');
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({
      enabled: false,
      driver: 'openai-compatible',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiKeyEnv: ENV_NAME,
      model: 'glm-asr-2512',
      language: 'zh',
      apiKeyConfigured: true,
    });
  });

  it('PUT /api/settings/transcription rejects invalid URL scheme or embedded credentials with 400 CONFIG_INVALID', async () => {
    const app = await createServer(rt);
    const res = await app.request('/api/settings/transcription', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://user:secret@api.openai.com/v1' }),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('CONFIG_INVALID');
  });

  it('PUT /api/settings/transcription rejects raw secret key pasted into apiKeyEnv with 400 CONFIG_INVALID', async () => {
    const app = await createServer(rt);
    const res = await app.request('/api/settings/transcription', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKeyEnv: 'sk-live-secret-12345' }),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('CONFIG_INVALID');
  });

  it('PUT /api/settings/transcription rejects unsupported driver with 400 CONFIG_INVALID', async () => {
    const app = await createServer(rt);
    const res = await app.request('/api/settings/transcription', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driver: 'unknown' }),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('CONFIG_INVALID');
  });
});

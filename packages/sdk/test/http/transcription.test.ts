import { describe, it, expect, afterEach, vi } from 'vitest';
import { ApiError } from '../../src/error.js';
import { createHttpTranscriptionClient } from '../../src/http/transcription.js';

describe('createHttpTranscriptionClient.transcribe', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('posts multipart audio form data to /api/audio/transcriptions and returns result', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ text: 'hello world', durationInSeconds: 1.5 }), {
        status: 200,
      })
    );

    const client = createHttpTranscriptionClient('http://127.0.0.1:4321');
    const out = await client.transcribe({
      audio: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/wav',
      filename: 'rec.wav',
      language: 'en',
      prompt: 'CodingCode',
    });

    const call = fetchSpy.mock.calls[0]!;
    const capturedUrl = String(call[0]);
    const capturedForm = call[1]?.body as FormData;

    expect(capturedUrl).toBe('http://127.0.0.1:4321/api/audio/transcriptions');
    const file = capturedForm.get('file') as File;
    expect(file.name).toBe('rec.wav');
    expect(file.size).toBe(3);
    expect(capturedForm.get('language')).toBe('en');
    expect(capturedForm.get('prompt')).toBe('CodingCode');
    expect(out).toEqual({ text: 'hello world', durationInSeconds: 1.5 });
  });

  it('preserves explicit mimeType when audio is an untyped Blob', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ text: 'ok' }), { status: 200 }));

    const client = createHttpTranscriptionClient('http://127.0.0.1:4321');
    await client.transcribe({
      audio: new Blob([new Uint8Array([1, 2])]),
      mimeType: 'audio/wav',
    });

    const capturedForm = fetchSpy.mock.calls[0]![1]?.body as FormData;
    const file = capturedForm.get('file') as File;
    expect(file.type).toBe('audio/wav');
  });

  it('throws ApiError with server error code on non-2xx response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: 'CONFIG_MISSING', message: 'missing key' } }),
        { status: 400 }
      )
    );

    const client = createHttpTranscriptionClient('http://127.0.0.1:4321');
    let caught: unknown;
    try {
      await client.transcribe({ audio: new Uint8Array([1]) });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(400);
    expect((caught as ApiError).body?.code).toBe('CONFIG_MISSING');
  });
});

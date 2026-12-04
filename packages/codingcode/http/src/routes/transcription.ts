import * as HttpRouter from '@effect/platform/HttpRouter';
import { Effect } from 'effect';
import { AgentError, sniffMediaMime } from '@codingcode/util';
import { MAX_TRANSCRIPTION_BYTES, TranscriptionService } from '@codingcode/transcription';
import { json, webRequest, type Handler, type Router } from '../handler.js';

const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

function startsWithRiff(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46
  );
}

function startsWithOggS(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x4f &&
    bytes[1] === 0x67 &&
    bytes[2] === 0x67 &&
    bytes[3] === 0x53
  );
}

function resolveAudioMime(bytes: Uint8Array, declaredMime: string): string {
  const sniffed = sniffMediaMime(bytes);
  if (sniffed !== null) {
    if (!sniffed.startsWith('audio/')) {
      throw AgentError.invalidInput(`Rejected non-audio payload detected as "${sniffed}"`);
    }
    return sniffed;
  }
  if (startsWithRiff(bytes)) {
    throw AgentError.invalidInput('Invalid RIFF container: expected WAVE audio');
  }
  if (startsWithOggS(bytes)) {
    return 'audio/ogg';
  }
  const normalized = declaredMime.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (normalized === 'audio/wav' || normalized === 'audio/x-wav') {
    throw AgentError.invalidInput('Declared audio/wav payload is missing RIFF/WAVE header');
  }
  if (normalized === 'audio/ogg' || normalized === 'application/ogg') {
    throw AgentError.invalidInput('Declared Ogg payload is missing OggS header');
  }
  if (normalized.startsWith('audio/')) return normalized;
  throw AgentError.invalidInput('Unsupported audio format: expected an audio/* file');
}

const postTranscription: Handler = Effect.gen(function* () {
  const req = yield* webRequest;
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (
      Number.isFinite(contentLength) &&
      contentLength > MAX_TRANSCRIPTION_BYTES + MULTIPART_OVERHEAD_BYTES
    ) {
      return yield* Effect.fail(
        AgentError.invalidInput(`Request body exceeds ${MAX_TRANSCRIPTION_BYTES} bytes limit`)
      );
    }
  }

  const form = yield* Effect.tryPromise({
    try: () => req.formData(),
    catch: (cause) =>
      AgentError.invalidInput(
        `Expected multipart/form-data body: ${cause instanceof Error ? cause.message : String(cause)}`
      ),
  });

  const fileEntry = form.get('file');
  if (!(fileEntry instanceof Blob)) {
    return yield* Effect.fail(AgentError.invalidInput('Missing audio "file" field in form data'));
  }
  if (fileEntry.size === 0) {
    return yield* Effect.fail(AgentError.invalidInput('Audio file is empty'));
  }
  if (fileEntry.size > MAX_TRANSCRIPTION_BYTES) {
    return yield* Effect.fail(
      AgentError.invalidInput(`Audio file exceeds ${MAX_TRANSCRIPTION_BYTES} bytes limit`)
    );
  }

  const bytes = yield* Effect.tryPromise({
    try: async () => new Uint8Array(await fileEntry.arrayBuffer()),
    catch: (cause) =>
      AgentError.invalidInput(
        `Failed to read audio bytes: ${cause instanceof Error ? cause.message : String(cause)}`
      ),
  });

  const mimeType = yield* Effect.try({
    try: () => resolveAudioMime(bytes, fileEntry.type),
    catch: (e) => (e instanceof AgentError ? e : AgentError.invalidInput(String(e))),
  });

  const filename = fileEntry instanceof File && fileEntry.name ? fileEntry.name : undefined;
  const langRaw = form.get('language');
  const promptRaw = form.get('prompt');
  const language = typeof langRaw === 'string' && langRaw.trim() ? langRaw.trim() : undefined;
  const prompt = typeof promptRaw === 'string' && promptRaw.trim() ? promptRaw.trim() : undefined;

  const transcription = yield* TranscriptionService;
  const result = yield* transcription.transcribe({
    audio: bytes,
    mimeType,
    ...(filename ? { filename } : {}),
    ...(language ? { language } : {}),
    ...(prompt ? { prompt } : {}),
    signal: req.signal,
  });

  return json(result);
});

export const addTranscriptionRoutes = (router: Router): Router =>
  router.pipe(HttpRouter.post('/api/audio/transcriptions', postTranscription));

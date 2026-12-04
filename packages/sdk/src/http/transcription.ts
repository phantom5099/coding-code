import type { TranscribeAudioInput, TranscriptionClient, TranscriptionResult } from '../contracts.js';
import { ApiError } from '../error.js';
import { parseErrorBody } from './request.js';

const TRANSCRIPTIONS_PATH = '/api/audio/transcriptions';

export function createHttpTranscriptionClient(baseUrl: string): TranscriptionClient {
  return {
    async transcribe(input: TranscribeAudioInput): Promise<TranscriptionResult> {
      const mimeType =
        input.mimeType ??
        (input.audio instanceof Blob && input.audio.type ? input.audio.type : 'audio/wav');
      const blob =
        input.audio instanceof Blob
          ? input.audio.type === mimeType
            ? input.audio
            : new Blob([input.audio], { type: mimeType })
          : new Blob([new Uint8Array(input.audio)], { type: mimeType });
      const filename = input.filename ?? 'speech.wav';

      const form = new FormData();
      form.append('file', blob, filename);
      if (input.language?.trim()) form.append('language', input.language.trim());
      if (input.prompt?.trim()) form.append('prompt', input.prompt.trim());

      const res = await fetch(`${baseUrl}${TRANSCRIPTIONS_PATH}`, {
        method: 'POST',
        body: form,
        signal: input.signal,
      });
      if (!res.ok) {
        throw new ApiError(res.status, TRANSCRIPTIONS_PATH, await parseErrorBody(res));
      }
      return (await res.json()) as TranscriptionResult;
    },
  };
}

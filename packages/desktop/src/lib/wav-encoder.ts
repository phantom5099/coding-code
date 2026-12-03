export const TARGET_SAMPLE_RATE = 16_000;

export function mergeFloat32Chunks(chunks: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

export function resampleLinearOrBox(
  samples: Float32Array,
  inputSampleRate: number,
  targetSampleRate = TARGET_SAMPLE_RATE
): Float32Array {
  if (
    samples.length === 0 ||
    inputSampleRate <= 0 ||
    targetSampleRate <= 0 ||
    !Number.isFinite(inputSampleRate) ||
    !Number.isFinite(targetSampleRate) ||
    inputSampleRate === targetSampleRate
  ) {
    return samples;
  }
  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outputLength);

  if (ratio > 1) {
    for (let i = 0; i < outputLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
      if (end <= start) {
        out[i] = samples[Math.min(start, samples.length - 1)] ?? 0;
        continue;
      }
      let sum = 0;
      for (let j = start; j < end; j++) sum += samples[j] ?? 0;
      out[i] = sum / (end - start);
    }
    return out;
  }

  for (let i = 0; i < outputLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = samples[idx] ?? 0;
    const b = samples[Math.min(idx + 1, samples.length - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export interface AudioMetrics {
  readonly durationMs: number;
  readonly rms: number;
  readonly peak: number;
}

export function computeAudioMetrics(samples: Float32Array, sampleRate: number): AudioMetrics {
  if (samples.length === 0 || sampleRate <= 0) {
    return { durationMs: 0, rms: 0, peak: 0 };
  }
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i] ?? 0);
    if (v > peak) peak = v;
    sumSq += v * v;
  }
  return {
    durationMs: (samples.length / sampleRate) * 1000,
    rms: Math.sqrt(sumSq / samples.length),
    peak,
  };
}

function writeAscii(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

export function encodeMonoPcm16Wav(
  samples: Float32Array,
  sampleRate = TARGET_SAMPLE_RATE
): Blob {
  const bytesPerSample = 2;
  const dataBytes = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const pcm = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    view.setInt16(offset, Math.round(pcm), true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9_]/.test(ch);
}

export function insertTranscriptAtSelection(
  currentText: string,
  selectionStart: number,
  selectionEnd: number,
  transcript: string
): { nextText: string; nextCaret: number } {
  const clean = transcript.trim();
  if (!clean) {
    return { nextText: currentText, nextCaret: selectionStart };
  }
  const start = Math.max(0, Math.min(selectionStart, currentText.length));
  const end = Math.max(start, Math.min(selectionEnd, currentText.length));
  const before = currentText.slice(0, start);
  const after = currentText.slice(end);

  const needLeadingSpace =
    before.length > 0 &&
    isAsciiWordChar(before[before.length - 1]) &&
    isAsciiWordChar(clean[0]);
  const needTrailingSpace =
    after.length > 0 &&
    isAsciiWordChar(clean[clean.length - 1]) &&
    isAsciiWordChar(after[0]);

  const leading = needLeadingSpace ? ' ' : '';
  const trailing = needTrailingSpace ? ' ' : '';
  return {
    nextText: `${before}${leading}${clean}${trailing}${after}`,
    nextCaret: before.length + leading.length + clean.length,
  };
}

import { describe, it, expect } from 'vitest';
import {
  computeAudioMetrics,
  encodeMonoPcm16Wav,
  insertTranscriptAtSelection,
  mergeFloat32Chunks,
  resampleLinearOrBox,
} from '../src/lib/wav-encoder';

function readAscii(view: DataView, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

describe('wav-encoder pure helpers', () => {
  it('mergeFloat32Chunks concatenates chunks in order', () => {
    const merged = mergeFloat32Chunks([
      new Float32Array([0.1, 0.2]),
      new Float32Array([]),
      new Float32Array([-0.5]),
    ]);
    expect(Array.from(merged)).toEqual([
      expect.closeTo(0.1, 5),
      expect.closeTo(0.2, 5),
      expect.closeTo(-0.5, 5),
    ]);
  });

  it('resampleLinearOrBox downsamples 48kHz to 16kHz via box averaging', () => {
    const input48k = new Float32Array([0.6, 0.6, 0.6, -0.3, -0.3, -0.3]);
    const down = resampleLinearOrBox(input48k, 48_000, 16_000);
    expect(down.length).toBe(2);
    expect(down[0]).toBeCloseTo(0.6, 5);
    expect(down[1]).toBeCloseTo(-0.3, 5);
  });

  it('resampleLinearOrBox upsamples 8kHz to 16kHz via linear interpolation', () => {
    const input8k = new Float32Array([0, 1]);
    const up = resampleLinearOrBox(input8k, 8_000, 16_000);
    expect(up.length).toBe(4);
    expect(up[0]).toBeCloseTo(0, 5);
    expect(up[1]).toBeCloseTo(0.5, 5);
    expect(up[2]).toBeCloseTo(1, 5);
  });

  it('resampleLinearOrBox returns original samples when sample rate is non-positive or NaN', () => {
    const samples = new Float32Array([0.25, -0.25]);
    expect(resampleLinearOrBox(samples, 0, 16_000)).toBe(samples);
    expect(resampleLinearOrBox(samples, Number.NaN, 16_000)).toBe(samples);
  });

  it('computeAudioMetrics computes duration, RMS, and peak for non-empty waveform', () => {
    const samples = new Float32Array(8_000);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = i % 2 === 0 ? 0.5 : -0.5;
    }
    const metrics = computeAudioMetrics(samples, 16_000);
    expect(metrics.durationMs).toBe(500);
    expect(metrics.rms).toBeCloseTo(0.5, 5);
    expect(metrics.peak).toBeCloseTo(0.5, 5);
  });

  it('computeAudioMetrics returns zeros for empty buffer', () => {
    expect(computeAudioMetrics(new Float32Array(0), 16_000)).toEqual({
      durationMs: 0,
      rms: 0,
      peak: 0,
    });
  });

  it('encodeMonoPcm16Wav writes valid 16-bit mono RIFF/WAVE header and clamps out-of-range samples', async () => {
    const samples = new Float32Array([-2.0, 0, 0.5, 2.0]);
    const blob = encodeMonoPcm16Wav(samples, 16_000);

    expect(blob.type).toBe('audio/wav');
    const buf = await blob.arrayBuffer();
    expect(buf.byteLength).toBe(44 + samples.length * 2);

    const view = new DataView(buf);
    expect(readAscii(view, 0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + samples.length * 2);
    expect(readAscii(view, 8, 4)).toBe('WAVE');
    expect(readAscii(view, 12, 4)).toBe('fmt ');
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint32(28, true)).toBe(32_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(readAscii(view, 36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(samples.length * 2);

    expect(view.getInt16(44, true)).toBe(-32768);
    expect(view.getInt16(46, true)).toBe(0);
    expect(view.getInt16(48, true)).toBe(16384);
    expect(view.getInt16(50, true)).toBe(32767);
  });

  it('insertTranscriptAtSelection replaces selected range and places caret at end of transcript', () => {
    expect(insertTranscriptAtSelection('fix bug now', 4, 7, 'authFlow')).toEqual({
      nextText: 'fix authFlow now',
      nextCaret: 12,
    });
  });

  it('insertTranscriptAtSelection pads spaces between adjacent ASCII word characters', () => {
    expect(insertTranscriptAtSelection('runtest', 3, 3, 'unit')).toEqual({
      nextText: 'run unit test',
      nextCaret: 8,
    });
  });

  it('insertTranscriptAtSelection inserts without extra spaces between Chinese characters', () => {
    expect(insertTranscriptAtSelection('请修改组件', 3, 3, '输入框')).toEqual({
      nextText: '请修改输入框组件',
      nextCaret: 6,
    });
  });
});

/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook, cleanup } from '@testing-library/react';
import { ApiError } from '@codingcode/sdk';

const transcribeMock = vi.fn();

vi.mock('../src/lib/core-api', () => ({
  transcribeAudio: (...args: unknown[]) => transcribeMock(...args),
}));

import { useVoiceDictation } from '../src/hooks/useVoiceDictation';

interface WorkletPort {
  onmessage: ((ev: MessageEvent<Float32Array>) => void) | null;
}

describe('useVoiceDictation', () => {
  let latestPort: WorkletPort | null = null;
  let stopTrackMock: ReturnType<typeof vi.fn>;
  let closeAudioCtxMock: ReturnType<typeof vi.fn>;
  let getUserMediaMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    latestPort = null;
    transcribeMock.mockReset();
    stopTrackMock = vi.fn();
    closeAudioCtxMock = vi.fn().mockResolvedValue(undefined);
    getUserMediaMock = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: stopTrackMock }],
    });

    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: getUserMediaMock },
      configurable: true,
      writable: true,
    });

    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn().mockReturnValue('blob:mock-worklet'),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: vi.fn(),
      configurable: true,
      writable: true,
    });

    class FakeAudioContext {
      sampleRate = 16_000;
      state = 'running';
      resume = vi.fn().mockResolvedValue(undefined);
      audioWorklet = {
        addModule: vi.fn().mockResolvedValue(undefined),
      };
      createMediaStreamSource = vi.fn().mockReturnValue({
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
      close = closeAudioCtxMock;
    }

    class FakeAudioWorkletNode {
      port: WorkletPort;
      disconnect = vi.fn();
      constructor() {
        const port: WorkletPort = { onmessage: null };
        this.port = port;
        latestPort = port;
      }
    }

    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
    delete (window as { electronAPI?: unknown }).electronAPI;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function pushSpeechFrame(sampleCount: number, amplitude: number) {
    const frame = new Float32Array(sampleCount);
    frame.fill(amplitude);
    latestPort?.onmessage?.({ data: frame } as MessageEvent<Float32Array>);
  }

  it('records speech frames, uploads encoded WAV, emits transcript, and releases media resources', async () => {
    transcribeMock.mockResolvedValue({ text: '把接口抽成独立层' });
    const onTranscript = vi.fn();
    const onNotice = vi.fn();

    const { result } = renderHook(() =>
      useVoiceDictation({
        onTranscript,
        onNotice,
        getPromptHint: () => 'coding-code',
      })
    );

    await act(async () => {
      await result.current.startRecording();
    });
    expect(result.current.phase).toBe('recording');

    act(() => {
      pushSpeechFrame(8_000, 0.25);
    });

    await act(async () => {
      await result.current.finishRecording();
    });

    expect(result.current.phase).toBe('idle');
    expect(stopTrackMock).toHaveBeenCalledTimes(1);
    expect(closeAudioCtxMock).toHaveBeenCalledTimes(1);
    expect(transcribeMock).toHaveBeenCalledTimes(1);
    const callArg = transcribeMock.mock.calls[0]?.[0] as {
      audio: Blob;
      mimeType: string;
      prompt?: string;
    };
    expect(callArg.mimeType).toBe('audio/wav');
    expect(callArg.prompt).toBe('coding-code');
    expect(callArg.audio.size).toBe(44 + 8_000 * 2);
    expect(onTranscript).toHaveBeenCalledWith('把接口抽成独立层');
  });

  it('blocks recordings shorter than 300ms without calling transcribeAudio', async () => {
    const onTranscript = vi.fn();
    let lastNotice: string | null = null;

    const { result } = renderHook(() =>
      useVoiceDictation({
        onTranscript,
        onNotice: (msg) => {
          lastNotice = msg;
        },
      })
    );

    await act(async () => {
      await result.current.startRecording();
    });
    act(() => {
      pushSpeechFrame(1_600, 0.3);
    });
    await act(async () => {
      await result.current.finishRecording();
    });

    expect(transcribeMock).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
    expect(typeof lastNotice).toBe('string');
    expect((lastNotice ?? '').length).toBeGreaterThan(0);
  });

  it('blocks pure silence recordings without calling transcribeAudio', async () => {
    const onTranscript = vi.fn();
    let lastNotice: string | null = null;

    const { result } = renderHook(() =>
      useVoiceDictation({
        onTranscript,
        onNotice: (msg) => {
          lastNotice = msg;
        },
      })
    );

    await act(async () => {
      await result.current.startRecording();
    });
    act(() => {
      pushSpeechFrame(8_000, 0);
    });
    await act(async () => {
      await result.current.finishRecording();
    });

    expect(transcribeMock).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
    expect(typeof lastNotice).toBe('string');
    expect((lastNotice ?? '').length).toBeGreaterThan(0);
  });

  it('discards captured frames and stops tracks when cancelled during recording', async () => {
    const { result } = renderHook(() =>
      useVoiceDictation({
        onTranscript: vi.fn(),
        onNotice: vi.fn(),
      })
    );

    await act(async () => {
      await result.current.startRecording();
    });
    act(() => {
      pushSpeechFrame(8_000, 0.2);
    });
    await act(async () => {
      await result.current.cancelRecording();
    });

    expect(result.current.phase).toBe('idle');
    expect(transcribeMock).not.toHaveBeenCalled();
    expect(stopTrackMock).toHaveBeenCalledTimes(1);
  });

  it('aborts in-flight transcription without error notice when cancelled during transcribing', async () => {
    const onTranscript = vi.fn();
    let lastNotice: string | null = null;
    const state: { signal: AbortSignal | undefined } = { signal: undefined };

    transcribeMock.mockImplementation(({ signal }: { signal?: AbortSignal }) => {
      state.signal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const { result } = renderHook(() =>
      useVoiceDictation({
        onTranscript,
        onNotice: (msg) => {
          lastNotice = msg;
        },
      })
    );

    await act(async () => {
      await result.current.startRecording();
    });
    act(() => {
      pushSpeechFrame(8_000, 0.25);
    });

    let finishPromise!: Promise<void>;
    act(() => {
      finishPromise = result.current.finishRecording();
    });
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      await result.current.cancelRecording();
      await finishPromise;
    });

    expect(state.signal?.aborted).toBe(true);
    expect(result.current.phase).toBe('idle');
    expect(lastNotice).toBeNull();
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it('ignores concurrent startRecording calls while getUserMedia is still pending', async () => {
    let resolveMedia!: (stream: { getTracks: () => Array<{ stop: () => void }> }) => void;
    getUserMediaMock.mockReturnValue(
      new Promise((resolve) => {
        resolveMedia = resolve;
      })
    );

    const { result } = renderHook(() =>
      useVoiceDictation({
        onTranscript: vi.fn(),
        onNotice: vi.fn(),
      })
    );

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    await act(async () => {
      p1 = result.current.startRecording();
      p2 = result.current.startRecording();
      await Promise.resolve();
    });

    expect(getUserMediaMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveMedia({ getTracks: () => [{ stop: stopTrackMock }] });
      await Promise.all([p1, p2]);
    });

    expect(result.current.phase).toBe('recording');
    expect(stopTrackMock).not.toHaveBeenCalled();
  });

  it('stops newly acquired MediaStream immediately if component unmounts while getUserMedia is pending', async () => {
    let resolveMedia!: (stream: { getTracks: () => Array<{ stop: () => void }> }) => void;
    getUserMediaMock.mockReturnValue(
      new Promise((resolve) => {
        resolveMedia = resolve;
      })
    );

    const { result, unmount } = renderHook(() =>
      useVoiceDictation({
        onTranscript: vi.fn(),
        onNotice: vi.fn(),
      })
    );

    let pendingStart!: Promise<void>;
    await act(async () => {
      pendingStart = result.current.startRecording();
      await Promise.resolve();
    });

    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    unmount();

    await act(async () => {
      resolveMedia({ getTracks: () => [{ stop: stopTrackMock }] });
      await pendingStart;
    });

    expect(stopTrackMock).toHaveBeenCalledTimes(1);
  });

  it('retains failed audio blob and succeeds on retryLastFailed without reopening microphone', async () => {
    transcribeMock
      .mockRejectedValueOnce(
        new ApiError(400, '/api/audio/transcriptions', {
          code: 'CONFIG_MISSING',
          message: 'missing key',
        })
      )
      .mockResolvedValueOnce({ text: '重试成功文本' });

    const onTranscript = vi.fn();
    const onNotice = vi.fn();

    const { result } = renderHook(() =>
      useVoiceDictation({
        onTranscript,
        onNotice,
      })
    );

    await act(async () => {
      await result.current.startRecording();
    });
    act(() => {
      pushSpeechFrame(8_000, 0.25);
    });
    await act(async () => {
      await result.current.finishRecording();
    });

    expect(result.current.lastFailedBlob).toBeInstanceOf(Blob);
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    expect(onTranscript).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.retryLastFailed();
    });

    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    expect(transcribeMock).toHaveBeenCalledTimes(2);
    expect(result.current.lastFailedBlob).toBeNull();
    expect(onTranscript).toHaveBeenCalledWith('重试成功文本');
  });

  it('aborts before getUserMedia when OS microphone permission is denied', async () => {
    (window as { electronAPI?: unknown }).electronAPI = {
      ensureMicrophoneAccess: vi.fn().mockResolvedValue({ granted: false, status: 'denied' }),
    };

    let lastNotice: string | null = null;
    const { result } = renderHook(() =>
      useVoiceDictation({
        onTranscript: vi.fn(),
        onNotice: (msg) => {
          lastNotice = msg;
        },
      })
    );

    await act(async () => {
      await result.current.startRecording();
    });

    expect(getUserMediaMock).not.toHaveBeenCalled();
    expect(result.current.phase).toBe('idle');
    expect(typeof lastNotice).toBe('string');
    expect((lastNotice ?? '').length).toBeGreaterThan(0);
  });
});

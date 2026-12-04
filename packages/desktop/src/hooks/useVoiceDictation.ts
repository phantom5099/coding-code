import { useState, useRef, useCallback, useEffect } from 'react';
import { ApiError } from '@codingcode/sdk';
import { transcribeAudio } from '../lib/core-api';
import {
  TARGET_SAMPLE_RATE,
  computeAudioMetrics,
  encodeMonoPcm16Wav,
  mergeFloat32Chunks,
  resampleLinearOrBox,
} from '../lib/wav-encoder';

export type DictationPhase = 'idle' | 'recording' | 'transcribing';

const LEVEL_BAR_COUNT = 24;
const MIN_DURATION_MS = 300;
const MIN_PEAK_THRESHOLD = 0.01;
const MIN_RMS_THRESHOLD = 0.0025;

const WORKLET_PROCESSOR_SOURCE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length > 0) {
      const copy = new Float32Array(channel.length);
      copy.set(channel);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
`;

function formatDictationError(err: unknown): string {
  if (err instanceof ApiError) {
    return err.body?.message ?? `转写请求失败 (HTTP ${err.status})`;
  }
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
      return '麦克风权限被拒绝，请在系统设置中允许访问麦克风';
    }
    if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
      return '未检测到可用的麦克风设备';
    }
  }
  return err instanceof Error ? err.message : '语音转写失败';
}

export interface UseVoiceDictationOptions {
  onTranscript: (text: string) => void;
  onNotice: (message: string | null) => void;
  getPromptHint?: () => string | undefined;
}

export function useVoiceDictation({
  onTranscript,
  onNotice,
  getPromptHint,
}: UseVoiceDictationOptions) {
  const [phase, setPhase] = useState<DictationPhase>('idle');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [levels, setLevels] = useState<number[]>(() => Array(LEVEL_BAR_COUNT).fill(0));
  const [lastFailedBlob, setLastFailedBlob] = useState<Blob | null>(null);

  const mountedRef = useRef(true);
  const startingRef = useRef(false);
  const sessionSeqRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const workletUrlRef = useRef<string | null>(null);
  const chunksRef = useRef<Float32Array[]>([]);
  const sampleRateRef = useRef<number>(TARGET_SAMPLE_RATE);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastLevelPushRef = useRef<number>(0);

  const releaseCaptureResources = useCallback(async () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (sourceNodeRef.current) {
      sourceNodeRef.current.disconnect();
      sourceNodeRef.current = null;
    }
    if (workletNodeRef.current) {
      workletNodeRef.current.port.onmessage = null;
      workletNodeRef.current.disconnect();
      workletNodeRef.current = null;
    }
    if (workletUrlRef.current) {
      URL.revokeObjectURL(workletUrlRef.current);
      workletUrlRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      await ctx.close().catch(() => {});
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionSeqRef.current += 1;
      abortRef.current?.abort();
      void releaseCaptureResources();
    };
  }, [releaseCaptureResources]);

  const submitBlob = useCallback(
    async (wavBlob: Blob) => {
      if (!mountedRef.current) return;
      setPhase('transcribing');
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const prompt = getPromptHint?.();
        const result = await transcribeAudio({
          audio: wavBlob,
          mimeType: 'audio/wav',
          filename: 'speech.wav',
          ...(prompt ? { prompt } : {}),
          signal: controller.signal,
        });
        if (!mountedRef.current) return;
        setLastFailedBlob(null);
        if (!result.text.trim()) {
          onNotice('未识别出有效文字');
        } else {
          onNotice(null);
          onTranscript(result.text);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (controller.signal.aborted) {
          onNotice(null);
          return;
        }
        setLastFailedBlob(wavBlob);
        onNotice(formatDictationError(err));
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (mountedRef.current) {
          setPhase('idle');
        }
      }
    },
    [getPromptHint, onNotice, onTranscript]
  );

  const startRecording = useCallback(async () => {
    if (phase !== 'idle' || startingRef.current) return;
    startingRef.current = true;
    const seq = ++sessionSeqRef.current;
    onNotice(null);

    let localStream: MediaStream | null = null;
    let localCtx: AudioContext | null = null;
    let localUrl: string | null = null;

    const cleanupPending = async () => {
      if (localUrl) {
        URL.revokeObjectURL(localUrl);
        localUrl = null;
      }
      if (localStream) {
        for (const track of localStream.getTracks()) {
          track.stop();
        }
        localStream = null;
      }
      if (localCtx) {
        const ctx = localCtx;
        localCtx = null;
        await ctx.close().catch(() => {});
      }
    };

    const isStale = () => !mountedRef.current || sessionSeqRef.current !== seq;

    try {
      const access = await window.electronAPI?.ensureMicrophoneAccess?.();
      if (isStale()) return;
      if (access && !access.granted) {
        onNotice('麦克风权限未开启，请在系统隐私设置中允许访问麦克风');
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        onNotice('当前环境不支持麦克风采集');
        return;
      }

      localStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (isStale()) {
        await cleanupPending();
        return;
      }

      localCtx = new AudioContext();
      localUrl = URL.createObjectURL(
        new Blob([WORKLET_PROCESSOR_SOURCE], { type: 'application/javascript' })
      );
      await localCtx.audioWorklet.addModule(localUrl);
      if (isStale()) {
        await cleanupPending();
        return;
      }

      if (localCtx.state === 'suspended') {
        await localCtx.resume();
        if (isStale()) {
          await cleanupPending();
          return;
        }
      }

      const source = localCtx.createMediaStreamSource(localStream);
      const workletNode = new AudioWorkletNode(localCtx, 'pcm-capture-processor');

      streamRef.current = localStream;
      audioCtxRef.current = localCtx;
      sourceNodeRef.current = source;
      workletNodeRef.current = workletNode;
      workletUrlRef.current = localUrl;
      sampleRateRef.current = localCtx.sampleRate;
      chunksRef.current = [];
      localStream = null;
      localCtx = null;
      localUrl = null;

      workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
        const frame = event.data;
        chunksRef.current.push(frame);

        const now = performance.now();
        if (now - lastLevelPushRef.current >= 50) {
          lastLevelPushRef.current = now;
          let sumSq = 0;
          for (let i = 0; i < frame.length; i++) {
            const v = frame[i] ?? 0;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / frame.length);
          const normalized = Math.min(1, Math.pow(rms * 6, 0.65));
          if (mountedRef.current) {
            setLevels((prev) => [...prev.slice(1), normalized]);
          }
        }
      };

      source.connect(workletNode);
      setLevels(Array(LEVEL_BAR_COUNT).fill(0));
      setElapsedSeconds(0);
      setPhase('recording');

      const startedAt = Date.now();
      timerRef.current = setInterval(() => {
        if (mountedRef.current) {
          setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
        }
      }, 250);
    } catch (err) {
      await cleanupPending();
      await releaseCaptureResources();
      if (mountedRef.current && sessionSeqRef.current === seq) {
        setPhase('idle');
        onNotice(formatDictationError(err));
      }
    } finally {
      startingRef.current = false;
    }
  }, [onNotice, phase, releaseCaptureResources]);

  const cancelRecording = useCallback(async () => {
    sessionSeqRef.current += 1;
    if (phase === 'transcribing') {
      abortRef.current?.abort();
      abortRef.current = null;
      setPhase('idle');
      return;
    }
    if (phase !== 'recording') return;
    await releaseCaptureResources();
    chunksRef.current = [];
    setLevels(Array(LEVEL_BAR_COUNT).fill(0));
    setElapsedSeconds(0);
    setPhase('idle');
  }, [phase, releaseCaptureResources]);

  const finishRecording = useCallback(async () => {
    if (phase !== 'recording') return;
    sessionSeqRef.current += 1;
    const rawChunks = chunksRef.current;
    const inputRate = sampleRateRef.current;
    chunksRef.current = [];
    await releaseCaptureResources();
    setLevels(Array(LEVEL_BAR_COUNT).fill(0));
    setElapsedSeconds(0);

    const merged = mergeFloat32Chunks(rawChunks);
    const resampled = resampleLinearOrBox(merged, inputRate, TARGET_SAMPLE_RATE);
    const metrics = computeAudioMetrics(resampled, TARGET_SAMPLE_RATE);

    if (metrics.durationMs < MIN_DURATION_MS) {
      setPhase('idle');
      onNotice('录音时长过短');
      return;
    }
    if (metrics.peak < MIN_PEAK_THRESHOLD && metrics.rms < MIN_RMS_THRESHOLD) {
      setPhase('idle');
      onNotice('未检测到有效语音，请检查麦克风输入');
      return;
    }

    const wavBlob = encodeMonoPcm16Wav(resampled, TARGET_SAMPLE_RATE);
    await submitBlob(wavBlob);
  }, [onNotice, phase, releaseCaptureResources, submitBlob]);

  const retryLastFailed = useCallback(async () => {
    if (!lastFailedBlob || phase !== 'idle') return;
    await submitBlob(lastFailedBlob);
  }, [lastFailedBlob, phase, submitBlob]);

  const clearLastFailed = useCallback(() => {
    setLastFailedBlob(null);
  }, []);

  return {
    phase,
    elapsedSeconds,
    levels,
    lastFailedBlob,
    startRecording,
    finishRecording,
    cancelRecording,
    retryLastFailed,
    clearLastFailed,
  };
}

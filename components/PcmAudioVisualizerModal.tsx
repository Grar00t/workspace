'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppLanguage } from '@/lib/i18n';
import { LANGUAGE_OPTIONS, STRINGS } from '@/lib/i18n';
import {
  base64ToUint8Array,
  computePcmMetrics,
  concatFloat32Chunks,
  dbfsToLinear,
  decodeWav16kPcm,
  downmixToMono,
  encodeWav16kMono,
  extractWaveformEnvelope,
  float32ToInt16Pcm,
  linearToDbfs,
  normalizePcmPeak,
  parseWavHeader,
  resampleLinearTo16k,
  TARGET_SAMPLE_RATE,
  verifyPcmNormalization,
  type WaveformEnvelopeBucket,
} from '@/lib/pcm';
import { getSovereignStrings } from '@/lib/sovereign-i18n';
import type { WorkspaceSource } from '@/lib/types';
import {
  Activity,
  AlertTriangle,
  Download,
  FileAudio,
  Loader2,
  Mic,
  Pause,
  Play,
  Plus,
  Sliders,
  Square,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

export interface PcmSavePayload {
  title: string;
  pcmSamples: Int16Array;
  normalize: boolean;
  targetPeakLinear: number;
  removeDcOffset: boolean;
  replaceSourceId?: string;
}

interface PcmAudioVisualizerModalProps {
  open: boolean;
  language: AppLanguage;
  initialSource?: WorkspaceSource | null;
  onClose: () => void;
  onSaveSource: (payload: PcmSavePayload) => Promise<void>;
}

type WaveformViewMode = 'normalized' | 'raw' | 'overlay';
type PlaybackTrackMode = 'normalized' | 'raw';

function formatPreciseSeconds(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0.000s';
  return `${sec.toFixed(3)}s`;
}

function buildInitialPcmState(
  initialSource: WorkspaceSource | null | undefined,
  language: AppLanguage,
  voiceNotePrefix: string
): {
  rawPcm: Int16Array | null;
  sourceSampleRate: number;
  clipTitle: string;
  errorMessage: string | null;
} {
  if (initialSource?.audioWavBase64) {
    try {
      const bytes = base64ToUint8Array(initialSource.audioWavBase64);
      const decoded = decodeWav16kPcm(bytes);
      return {
        rawPcm: decoded.pcm,
        sourceSampleRate: decoded.header.sampleRate || TARGET_SAMPLE_RATE,
        clipTitle: initialSource.title,
        errorMessage: null,
      };
    } catch (err) {
      return {
        rawPcm: null,
        sourceSampleRate: TARGET_SAMPLE_RATE,
        clipTitle: initialSource.title,
        errorMessage:
          err instanceof Error ? err.message : 'Unable to decode WAV PCM payload.',
      };
    }
  }
  const speechLocale =
    LANGUAGE_OPTIONS.find((l) => l.code === language)?.speechLang ?? 'en-US';
  const nowStr = new Date().toLocaleTimeString(speechLocale, {
    hour: '2-digit',
    minute: '2-digit',
  });
  return {
    rawPcm: null,
    sourceSampleRate: TARGET_SAMPLE_RATE,
    clipTitle: `${voiceNotePrefix} ${nowStr}`,
    errorMessage: null,
  };
}

export default function PcmAudioVisualizerModal({
  open,
  language,
  initialSource = null,
  onClose,
  onSaveSource,
}: PcmAudioVisualizerModalProps) {
  const t = STRINGS[language];
  const s = getSovereignStrings(language);
  const isRtl = language === 'ar';

  const [initialDecoded] = useState(() =>
    buildInitialPcmState(initialSource, language, t.voiceNotePrefix)
  );
  const [rawPcm, setRawPcm] = useState<Int16Array | null>(initialDecoded.rawPcm);
  const [sourceSampleRate, setSourceSampleRate] = useState<number>(
    initialDecoded.sourceSampleRate
  );
  const [clipTitle, setClipTitle] = useState<string>(initialDecoded.clipTitle);
  const [errorMessage, setErrorMessage] = useState<string | null>(
    initialDecoded.errorMessage
  );
  const [isRecording, setIsRecording] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // Interactive normalization & visualization controls
  const [applyNormalization, setApplyNormalization] = useState(true);
  const [targetPeakDbfs, setTargetPeakDbfs] = useState<number>(-1.0);
  const [removeDcOffset, setRemoveDcOffset] = useState<boolean>(true);
  const [viewMode, setViewMode] = useState<WaveformViewMode>('overlay');
  const [zoomFactor, setZoomFactor] = useState<number>(1);
  const [viewOffsetRatio, setViewOffsetRatio] = useState<number>(0);
  const [hoverInfo, setHoverInfo] = useState<{
    timeSec: number;
    sampleIdx: number;
    min: number;
    max: number;
  } | null>(null);

  // Playback state (A/B between Normalized & Raw)
  const [playbackTrack, setPlaybackTrack] = useState<PlaybackTrackMode>('normalized');
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [durationSec, setDurationSec] = useState(0);

  // Live capture animation & nodes
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const isDraggingCanvasRef = useRef(false);

  const micStreamRef = useRef<MediaStream | null>(null);
  const micCtxRef = useRef<AudioContext | null>(null);
  const micProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micAnalyserRef = useRef<AnalyserNode | null>(null);
  const micChunksRef = useRef<Float32Array[]>([]);
  const liveMeterHistoryRef = useRef<number[]>([]);
  const animFrameRef = useRef<number | null>(null);
  const liveSamplesTotalRef = useRef<number>(0);
  const [liveCaptureSeconds, setLiveCaptureSeconds] = useState<number>(0);

  const cleanupMic = useCallback(async () => {
    if (animFrameRef.current !== null) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    if (micProcessorRef.current) {
      micProcessorRef.current.disconnect();
      micProcessorRef.current.onaudioprocess = null;
      micProcessorRef.current = null;
    }
    if (micAnalyserRef.current) {
      micAnalyserRef.current.disconnect();
      micAnalyserRef.current = null;
    }
    if (micSourceRef.current) {
      micSourceRef.current.disconnect();
      micSourceRef.current = null;
    }
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        track.stop();
      }
      micStreamRef.current = null;
    }
    if (micCtxRef.current && micCtxRef.current.state !== 'closed') {
      await micCtxRef.current.close().catch(() => undefined);
      micCtxRef.current = null;
    }
  }, []);

  // Cleanup microphone & audio element on unmount
  useEffect(() => {
    const audioEl = audioRef.current;
    return () => {
      void cleanupMic();
      if (audioEl) {
        audioEl.pause();
      }
    };
  }, [cleanupMic]);

  const targetPeakLinear = useMemo(
    () => dbfsToLinear(targetPeakDbfs),
    [targetPeakDbfs]
  );

  const normalizedResult = useMemo(() => {
    if (!rawPcm || rawPcm.length === 0) {
      return {
        normalized: new Int16Array(0),
        appliedGainDb: 0,
        removedDcOffset: 0,
      };
    }
    if (!applyNormalization) {
      return {
        normalized: rawPcm,
        appliedGainDb: 0,
        removedDcOffset: 0,
      };
    }
    return normalizePcmPeak(rawPcm, targetPeakLinear, {
      removeDcOffset,
    });
  }, [rawPcm, applyNormalization, targetPeakLinear, removeDcOffset]);

  const activeOutputPcm = normalizedResult.normalized;

  const rawMetrics = useMemo(
    () => (rawPcm ? computePcmMetrics(rawPcm) : null),
    [rawPcm]
  );

  const outputMetrics = useMemo(
    () => (activeOutputPcm.length > 0 ? computePcmMetrics(activeOutputPcm) : null),
    [activeOutputPcm]
  );

  const outputWavBytes = useMemo(
    () => (activeOutputPcm.length > 0 ? encodeWav16kMono(activeOutputPcm) : null),
    [activeOutputPcm]
  );

  const rawWavBytes = useMemo(
    () => (rawPcm && rawPcm.length > 0 ? encodeWav16kMono(rawPcm) : null),
    [rawPcm]
  );

  const verificationReport = useMemo(() => {
    if (!outputWavBytes || activeOutputPcm.length === 0) return null;
    const header = parseWavHeader(outputWavBytes);
    return {
      header,
      report: verifyPcmNormalization(activeOutputPcm, header),
    };
  }, [outputWavBytes, activeOutputPcm]);

  // Real object URLs for A/B audio playback
  const activeAudioUrl = useMemo(() => {
    const bytes = playbackTrack === 'raw' ? rawWavBytes : outputWavBytes;
    if (!bytes || bytes.length === 0) return null;
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    const blob = new Blob([copy.buffer], { type: 'audio/wav' });
    return URL.createObjectURL(blob);
  }, [playbackTrack, rawWavBytes, outputWavBytes]);

  useEffect(() => {
    const urlToRevoke = activeAudioUrl;
    const audioEl = audioRef.current;
    return () => {
      if (audioEl) {
        audioEl.pause();
        audioEl.removeAttribute('src');
        audioEl.load();
      }
      if (urlToRevoke) {
        setTimeout(() => {
          URL.revokeObjectURL(urlToRevoke);
        }, 50);
      }
    };
  }, [activeAudioUrl]);

  // Sliced window for zoom & envelope computation
  const { windowStartSample, windowEndSample, rawEnvelope, normEnvelope } = useMemo(() => {
    if (!rawPcm || rawPcm.length === 0) {
      return {
        windowStartSample: 0,
        windowEndSample: 0,
        rawEnvelope: [] as WaveformEnvelopeBucket[],
        normEnvelope: [] as WaveformEnvelopeBucket[],
      };
    }
    const total = rawPcm.length;
    const span = Math.max(160, Math.floor(total / Math.max(1, zoomFactor)));
    const maxStart = Math.max(0, total - span);
    const start = Math.min(maxStart, Math.floor(viewOffsetRatio * maxStart));
    const end = Math.min(total, start + span);

    const rawSlice = rawPcm.subarray(start, end);
    const normSlice = activeOutputPcm.subarray(start, end);
    return {
      windowStartSample: start,
      windowEndSample: end,
      rawEnvelope: extractWaveformEnvelope(rawSlice, 180),
      normEnvelope: extractWaveformEnvelope(normSlice, 180),
    };
  }, [rawPcm, activeOutputPcm, zoomFactor, viewOffsetRatio]);

  // Draw static/interactive waveform canvas whenever signal/zoom/playhead/theme changes
  useEffect(() => {
    if (!open || isRecording) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const rect = canvas.getBoundingClientRect();
    const cssWidth = Math.max(320, Math.round(rect.width || 680));
    const cssHeight = Math.max(160, Math.round(rect.height || 180));
    canvas.width = cssWidth * dpr;
    canvas.height = cssHeight * dpr;
    ctx.scale(dpr, dpr);

    const isDark = document.documentElement.classList.contains('dark');
    const bgColor = isDark ? '#131314' : '#FFFFFF';
    const gridColor = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)';
    const zeroColor = isDark ? 'rgba(255,255,255,0.18)' : 'rgba(15,23,42,0.18)';
    const targetLineColor = isDark ? 'rgba(129,201,149,0.55)' : 'rgba(22,163,74,0.55)';

    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    const midY = cssHeight / 2;
    const halfH = cssHeight * 0.44;

    // Horizontal reference gridlines (±1.0, ±0.5, 0.0)
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    for (const level of [-1, -0.5, 0.5, 1]) {
      const y = midY - level * halfH;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(cssWidth, y);
      ctx.stroke();
    }

    ctx.strokeStyle = zeroColor;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(cssWidth, midY);
    ctx.stroke();

    // Target peak threshold lines (±targetPeakLinear)
    if (applyNormalization) {
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = targetLineColor;
      ctx.lineWidth = 1;
      for (const sign of [1, -1]) {
        const y = midY - sign * targetPeakLinear * halfH;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(cssWidth, y);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (!rawPcm || rawPcm.length === 0 || normEnvelope.length === 0) {
      return;
    }

    const drawEnvelope = (
      env: WaveformEnvelopeBucket[],
      peakFill: string,
      rmsFill: string,
      clipFill: string
    ) => {
      const colW = cssWidth / env.length;
      const barW = Math.max(1.5, colW * 0.72);
      for (let i = 0; i < env.length; i += 1) {
        const b = env[i];
        const x = i * colW + (colW - barW) / 2;
        const yTop = midY - b.max * halfH;
        const yBot = midY - b.min * halfH;
        const peakH = Math.max(1.5, yBot - yTop);

        ctx.fillStyle = b.clipped ? clipFill : peakFill;
        ctx.fillRect(x, yTop, barW, peakH);

        if (b.rms > 0 && rmsFill) {
          const rH = Math.max(1, b.rms * 2 * halfH);
          ctx.fillStyle = rmsFill;
          ctx.fillRect(x, midY - b.rms * halfH, barW, rH);
        }
      }
    };

    if (viewMode === 'raw') {
      drawEnvelope(
        rawEnvelope,
        isDark ? 'rgba(251, 191, 36, 0.55)' : 'rgba(217, 119, 6, 0.5)',
        isDark ? 'rgba(251, 191, 36, 0.85)' : 'rgba(217, 119, 6, 0.85)',
        '#DC2626'
      );
    } else if (viewMode === 'overlay') {
      drawEnvelope(
        rawEnvelope,
        isDark ? 'rgba(154, 160, 166, 0.32)' : 'rgba(100, 116, 139, 0.28)',
        '',
        'rgba(220, 38, 38, 0.45)'
      );
      drawEnvelope(
        normEnvelope,
        isDark ? 'rgba(168, 199, 250, 0.78)' : 'rgba(37, 99, 235, 0.72)',
        isDark ? '#A8C7FA' : '#1D4ED8',
        '#DC2626'
      );
    } else {
      drawEnvelope(
        normEnvelope,
        isDark ? 'rgba(168, 199, 250, 0.72)' : 'rgba(37, 99, 235, 0.68)',
        isDark ? '#A8C7FA' : '#1D4ED8',
        '#DC2626'
      );
    }

    // Draw playback cursor inside visible window
    const totalSamples = rawPcm.length;
    const playheadSample = Math.round(currentTime * TARGET_SAMPLE_RATE);
    if (
      playheadSample >= windowStartSample &&
      playheadSample <= windowEndSample &&
      windowEndSample > windowStartSample
    ) {
      const ratioInWindow =
        (playheadSample - windowStartSample) / (windowEndSample - windowStartSample);
      const px = ratioInWindow * cssWidth;
      ctx.strokeStyle = isDark ? '#F2B8B5' : '#DC2626';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, cssHeight);
      ctx.stroke();
    } else if (totalSamples > 0 && currentTime > 0 && zoomFactor === 1) {
      const px = Math.min(cssWidth, Math.max(0, (playheadSample / totalSamples) * cssWidth));
      ctx.strokeStyle = isDark ? '#F2B8B5' : '#DC2626';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, cssHeight);
      ctx.stroke();
    }
  }, [
    open,
    isRecording,
    rawPcm,
    rawEnvelope,
    normEnvelope,
    viewMode,
    applyNormalization,
    targetPeakLinear,
    currentTime,
    windowStartSample,
    windowEndSample,
    zoomFactor,
  ]);

  const startLiveRecording = async () => {
    setErrorMessage(null);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setErrorMessage(t.micUnavailableNotice);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      const processor = ctx.createScriptProcessor(4096, 1, 1);

      micChunksRef.current = [];
      liveMeterHistoryRef.current = [];
      liveSamplesTotalRef.current = 0;
      setLiveCaptureSeconds(0);
      setSourceSampleRate(ctx.sampleRate);

      processor.onaudioprocess = (event) => {
        const ch0 = event.inputBuffer.getChannelData(0);
        const copy = new Float32Array(ch0);
        micChunksRef.current.push(copy);
        liveSamplesTotalRef.current += copy.length;

        let peak = 0;
        for (let i = 0; i < copy.length; i += 1) {
          const abs = Math.abs(copy[i]);
          if (abs > peak) peak = abs;
        }
        const history = liveMeterHistoryRef.current;
        history.push(peak);
        if (history.length > 160) history.shift();
        setLiveCaptureSeconds(
          Number((liveSamplesTotalRef.current / Math.max(1, ctx.sampleRate)).toFixed(2))
        );
      };

      source.connect(analyser);
      analyser.connect(processor);
      processor.connect(ctx.destination);

      micStreamRef.current = stream;
      micCtxRef.current = ctx;
      micSourceRef.current = source;
      micAnalyserRef.current = analyser;
      micProcessorRef.current = processor;
      setIsRecording(true);

      const timeData = new Float32Array(analyser.fftSize);
      const renderLiveFrame = () => {
        const canvas = canvasRef.current;
        if (canvas && micAnalyserRef.current) {
          const c2d = canvas.getContext('2d');
          if (c2d) {
            const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
            const rect = canvas.getBoundingClientRect();
            const w = Math.max(320, Math.round(rect.width || 680));
            const h = Math.max(160, Math.round(rect.height || 180));
            if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
              canvas.width = w * dpr;
              canvas.height = h * dpr;
            }
            c2d.setTransform(dpr, 0, 0, dpr, 0, 0);

            const isDark = document.documentElement.classList.contains('dark');
            c2d.fillStyle = isDark ? '#131314' : '#FFFFFF';
            c2d.fillRect(0, 0, w, h);

            const midY = h / 2;
            c2d.strokeStyle = isDark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.12)';
            c2d.lineWidth = 1;
            c2d.beginPath();
            c2d.moveTo(0, midY);
            c2d.lineTo(w, midY);
            c2d.stroke();

            // Draw rolling peak bars on left + live oscilloscope trace on full canvas
            const hist = liveMeterHistoryRef.current;
            const colW = w / 160;
            c2d.fillStyle = isDark ? 'rgba(168,199,250,0.28)' : 'rgba(37,99,235,0.2)';
            for (let i = 0; i < hist.length; i += 1) {
              const amp = Math.min(1, hist[i]);
              const bh = Math.max(2, amp * h * 0.86);
              c2d.fillRect(i * colW, midY - bh / 2, Math.max(1.5, colW * 0.7), bh);
            }

            micAnalyserRef.current.getFloatTimeDomainData(timeData);
            c2d.strokeStyle = isDark ? '#F2B8B5' : '#DC2626';
            c2d.lineWidth = 1.75;
            c2d.beginPath();
            for (let x = 0; x < w; x += 2) {
              const idx = Math.floor((x / w) * timeData.length);
              const y = midY - timeData[idx] * (h * 0.42);
              if (x === 0) c2d.moveTo(x, y);
              else c2d.lineTo(x, y);
            }
            c2d.stroke();
          }
        }
        animFrameRef.current = requestAnimationFrame(renderLiveFrame);
      };
      animFrameRef.current = requestAnimationFrame(renderLiveFrame);
    } catch (err) {
      await cleanupMic();
      setIsRecording(false);
      setErrorMessage(
        err instanceof Error && err.message ? err.message : t.micUnavailableNotice
      );
    }
  };

  const stopLiveRecording = async () => {
    const capturedRate = micCtxRef.current?.sampleRate ?? 48000;
    const chunks = micChunksRef.current;
    micChunksRef.current = [];
    setIsRecording(false);
    await cleanupMic();

    if (chunks.length === 0) {
      setErrorMessage(t.micEmptyNotice);
      return;
    }

    const merged = concatFloat32Chunks(chunks);
    const resampled = resampleLinearTo16k(merged, capturedRate);
    const pcmSamples = float32ToInt16Pcm(resampled);
    setSourceSampleRate(capturedRate);
    setRawPcm(pcmSamples);
    setCurrentTime(0);
    setZoomFactor(1);
    setViewOffsetRatio(0);
  };

  const handleUploadAudioFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMessage(null);
    setIsBusy(true);

    try {
      const buf = await file.arrayBuffer();
      const lower = file.name.toLowerCase();
      const bytes = new Uint8Array(buf);

      // Direct RIFF/WAVE decoding if WAV header is present (fast & preserves exact raw Int16 samples)
      if (
        lower.endsWith('.wav') &&
        bytes.length >= 44 &&
        bytes[0] === 0x52 &&
        bytes[1] === 0x49
      ) {
        try {
          const decodedWav = decodeWav16kPcm(bytes);
          setRawPcm(decodedWav.pcm);
          setSourceSampleRate(decodedWav.header.sampleRate || TARGET_SAMPLE_RATE);
          setClipTitle(file.name);
          setCurrentTime(0);
          setZoomFactor(1);
          setViewOffsetRatio(0);
          return;
        } catch {
          // Fall through to Web Audio decodeAudioData for non-16bit WAV codecs (float32, mu-law, etc.)
        }
      }

      const ctx = new window.AudioContext();
      try {
        const decoded = await ctx.decodeAudioData(buf.slice(0));
        const channels: Float32Array[] = [];
        for (let c = 0; c < decoded.numberOfChannels; c += 1) {
          channels.push(decoded.getChannelData(c));
        }
        const mono = downmixToMono(channels);
        const resampled = resampleLinearTo16k(mono, decoded.sampleRate);
        setRawPcm(float32ToInt16Pcm(resampled));
        setSourceSampleRate(decoded.sampleRate);
        setClipTitle(file.name);
        setCurrentTime(0);
        setZoomFactor(1);
        setViewOffsetRatio(0);
      } finally {
        await ctx.close().catch(() => undefined);
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : t.audioDecodeErrorNotice
      );
    } finally {
      setIsBusy(false);
    }
  };

  const seekAtClientX = (clientX: number, rect: DOMRect) => {
    if (!rawPcm || rawPcm.length === 0 || rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const sampleSpan = Math.max(1, windowEndSample - windowStartSample);
    const sampleIdx = Math.min(
      rawPcm.length - 1,
      Math.max(0, Math.round(windowStartSample + ratio * sampleSpan))
    );
    const targetSec = sampleIdx / TARGET_SAMPLE_RATE;
    setCurrentTime(targetSec);
    if (audioRef.current && Number.isFinite(audioRef.current.duration)) {
      audioRef.current.currentTime = Math.min(audioRef.current.duration, targetSec);
    }
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!rawPcm || rawPcm.length === 0 || isRecording) {
      setHoverInfo(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const bucketIdx = Math.min(
      normEnvelope.length - 1,
      Math.max(0, Math.floor(ratio * normEnvelope.length))
    );
    const bucket =
      (viewMode === 'raw' ? rawEnvelope : normEnvelope)[bucketIdx] ?? {
        min: 0,
        max: 0,
      };
    const sampleIdx = Math.min(
      rawPcm.length - 1,
      Math.max(
        0,
        Math.round(windowStartSample + ratio * Math.max(1, windowEndSample - windowStartSample))
      )
    );
    setHoverInfo({
      timeSec: sampleIdx / TARGET_SAMPLE_RATE,
      sampleIdx,
      min: bucket.min,
      max: bucket.max,
    });
    if (isDraggingCanvasRef.current) {
      seekAtClientX(e.clientX, rect);
    }
  };

  const handlePlayTrack = (mode: PlaybackTrackMode) => {
    const el = audioRef.current;
    if (!el || !rawPcm) return;
    if (playbackTrack === mode) {
      if (el.paused) {
        void el.play().catch((err) => {
          setErrorMessage(err instanceof Error ? err.message : 'Playback failed.');
        });
      } else {
        el.pause();
      }
      return;
    }
    setPlaybackTrack(mode);
    setIsPlaying(false);
    setTimeout(() => {
      const updated = audioRef.current;
      if (!updated) return;
      updated.currentTime = Math.min(currentTime, updated.duration || currentTime);
      void updated.play().catch((err) => {
        setErrorMessage(err instanceof Error ? err.message : 'Playback failed.');
      });
    }, 30);
  };

  const handleDownloadWav = () => {
    if (!outputWavBytes) return;
    const copy = new Uint8Array(outputWavBytes.length);
    copy.set(outputWavBytes);
    const blob = new Blob([copy.buffer], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const slug =
      clipTitle.trim().toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/g, '-') ||
      'audio-16k-mono';
    a.download = `${slug}.wav`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleSaveToWorkspace = async () => {
    if (!rawPcm || rawPcm.length === 0 || isSaving) return;
    setErrorMessage(null);
    setIsSaving(true);
    try {
      await onSaveSource({
        title: clipTitle.trim() || '16kHz PCM Audio',
        pcmSamples: rawPcm,
        normalize: applyNormalization,
        targetPeakLinear,
        removeDcOffset,
        replaceSourceId: initialSource?.id,
      });
      onClose();
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to save audio source.'
      );
    } finally {
      setIsSaving(false);
    }
  };

  if (!open) return null;

  const hasBuffer = Boolean(rawPcm && rawPcm.length > 0);
  const report = verificationReport?.report;
  const wavHeader = verificationReport?.header;

  const verificationChecks = report
    ? [
        {
          id: 'rate',
          label: s.pcmCheckSampleRate,
          ok: report.sampleRateOk,
          actual: `${wavHeader?.sampleRate ?? 0} Hz`,
        },
        {
          id: 'channels',
          label: s.pcmCheckChannels,
          ok: report.channelsOk,
          actual: `${wavHeader?.channels ?? 0}`,
        },
        {
          id: 'bits',
          label: s.pcmCheckBitDepth,
          ok: report.bitDepthOk,
          actual: `${wavHeader?.bitsPerSample ?? 0}-bit`,
        },
        {
          id: 'header',
          label: s.pcmCheckWavHeader,
          ok: report.wavHeaderOk,
          actual: `${wavHeader?.riffMarker ?? '-'}/${wavHeader?.waveMarker ?? '-'}`,
        },
        {
          id: 'dc',
          label: s.pcmCheckDcOffset,
          ok: report.dcOffsetOk,
          actual: report.dcOffset.toFixed(5),
        },
        {
          id: 'clip',
          label: s.pcmCheckClipping,
          ok: report.clippingOk,
          actual: `${report.clippedSamples}`,
        },
        {
          id: 'floor',
          label: s.pcmCheckSignalFloor,
          ok: report.nonSilentOk,
          actual: `${outputMetrics?.peakAmplitude.toFixed(4) ?? '0.0000'}`,
        },
      ]
    : [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="pcm-visualizer-title"
      dir={isRtl ? 'rtl' : 'ltr'}
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/65 backdrop-blur-[2px]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-4xl max-h-[92vh] flex flex-col rounded-2xl bg-white dark:bg-[#1E1F20] border border-slate-200 dark:border-white/[0.1] shadow-2xl overflow-hidden"
      >
        {/* Top Modal Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-white/[0.08] flex items-start justify-between gap-4 shrink-0">
          <div className="min-w-0 space-y-0.5">
            <h2
              id="pcm-visualizer-title"
              className="text-base font-semibold text-slate-900 dark:text-[#E3E3E3] flex items-center gap-2"
            >
              <Activity className="w-4 h-4 text-blue-600 dark:text-[#A8C7FA] shrink-0" />
              <span>{s.pcmModalTitle}</span>
            </h2>
            <p className="text-xs text-slate-500 dark:text-[#9AA0A6]">
              {s.pcmModalSubtitle}
            </p>
          </div>
          <button
            type="button"
            aria-label={t.cancel}
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-500 dark:text-[#9AA0A6] hover:text-slate-900 dark:hover:text-[#E3E3E3] hover:bg-slate-100 dark:hover:bg-white/[0.06] shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
          {/* Capture & Input Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={() =>
                  isRecording ? void stopLiveRecording() : void startLiveRecording()
                }
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium transition-colors whitespace-nowrap ${
                  isRecording
                    ? 'bg-rose-600 text-white hover:bg-rose-700'
                    : 'bg-blue-600 dark:bg-[#A8C7FA] text-white dark:text-[#062E6F] hover:opacity-95'
                }`}
              >
                {isRecording ? (
                  <Square className="w-3.5 h-3.5" />
                ) : (
                  <Mic className="w-3.5 h-3.5" />
                )}
                <span>{isRecording ? s.pcmStopRecordBtn : s.pcmRecordBtn}</span>
              </button>

              <button
                type="button"
                disabled={isRecording || isBusy}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 dark:bg-[#131314] hover:bg-slate-200 dark:hover:bg-[#28292C] border border-slate-200 dark:border-white/[0.08] text-xs font-medium text-slate-800 dark:text-[#E3E3E3] disabled:opacity-45 whitespace-nowrap"
              >
                {isBusy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Upload className="w-3.5 h-3.5 text-blue-600 dark:text-[#A8C7FA]" />
                )}
                <span>{s.pcmUploadAudioBtn}</span>
              </button>

              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*,.wav,.mp3,.ogg,.m4a,.webm,.flac"
                onChange={(e) => void handleUploadAudioFile(e)}
                className="sr-only"
              />
            </div>

            {isRecording ? (
              <span
                dir="ltr"
                className="text-xs font-mono tabular-nums text-rose-600 dark:text-[#F2B8B5]"
              >
                REC · {liveCaptureSeconds.toFixed(2)}s · {sourceSampleRate} Hz → 16,000 Hz
              </span>
            ) : hasBuffer ? (
              <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-[#9AA0A6]">
                {s.pcmCaptureRateNote(sourceSampleRate)}
              </span>
            ) : null}
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="px-3.5 py-2.5 rounded-xl bg-rose-50 dark:bg-[#2A1B1C] border border-rose-200 dark:border-[#F2B8B5]/30 flex items-center gap-2 text-xs text-rose-800 dark:text-[#F2B8B5]"
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {/* Interactive Waveform Canvas Surface */}
          <div className="rounded-2xl bg-slate-50 dark:bg-[#131314] border border-slate-200 dark:border-white/[0.08] p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-[#9AA0A6]">
                <FileAudio className="w-3.5 h-3.5 text-blue-600 dark:text-[#A8C7FA] shrink-0" />
                <span
                  dir="ltr"
                  className="font-medium text-slate-900 dark:text-[#E3E3E3]"
                >
                  16,000 Hz · Mono · 16-bit s16le
                </span>
                {hasBuffer && outputMetrics && (
                  <span dir="ltr" className="font-mono tabular-nums text-[11px]">
                    ({outputMetrics.sampleCount.toLocaleString()} samples ·{' '}
                    {formatPreciseSeconds(currentTime)} /{' '}
                    {formatPreciseSeconds(outputMetrics.durationSeconds)})
                  </span>
                )}
              </div>

              {/* View Switcher & Zoom Controls */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex items-center rounded-lg bg-white dark:bg-[#1E1F20] border border-slate-200 dark:border-white/[0.08] p-0.5 text-[11px]">
                  {(
                    [
                      { id: 'overlay', label: s.pcmViewOverlay },
                      { id: 'normalized', label: s.pcmViewNormalized },
                      { id: 'raw', label: s.pcmViewRaw },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={!hasBuffer}
                      onClick={() => setViewMode(opt.id)}
                      className={`px-2.5 py-1 rounded-md font-medium transition-colors whitespace-nowrap disabled:opacity-45 ${
                        viewMode === opt.id
                          ? 'bg-slate-900 dark:bg-[#28292C] text-white dark:text-[#E3E3E3]'
                          : 'text-slate-600 dark:text-[#9AA0A6] hover:text-slate-900 dark:hover:text-[#E3E3E3]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <div className="inline-flex items-center gap-1 rounded-lg bg-white dark:bg-[#1E1F20] border border-slate-200 dark:border-white/[0.08] p-0.5 text-[11px] font-mono tabular-nums">
                  <button
                    type="button"
                    disabled={!hasBuffer || zoomFactor <= 1}
                    aria-label="Zoom out waveform"
                    onClick={() => {
                      setZoomFactor((z) => Math.max(1, z / 2));
                      setViewOffsetRatio(0);
                    }}
                    className="p-1 rounded text-slate-600 dark:text-[#9AA0A6] disabled:opacity-35"
                  >
                    <ZoomOut className="w-3.5 h-3.5" />
                  </button>
                  <span className="px-1.5 text-slate-700 dark:text-[#E3E3E3]">
                    {zoomFactor}x
                  </span>
                  <button
                    type="button"
                    disabled={!hasBuffer || zoomFactor >= 8}
                    aria-label="Zoom in waveform"
                    onClick={() => setZoomFactor((z) => Math.min(8, z * 2))}
                    className="p-1 rounded text-slate-600 dark:text-[#9AA0A6] disabled:opacity-35"
                  >
                    <ZoomIn className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            <div className="relative rounded-xl overflow-hidden border border-slate-200 dark:border-white/[0.08] bg-white dark:bg-[#131314]">
              <canvas
                ref={canvasRef}
                data-testid="pcm-waveform-canvas"
                data-waveform-rendered={hasBuffer || isRecording ? 'true' : 'false'}
                data-normalized-pass={report ? String(report.normalizedPass) : 'none'}
                onPointerDown={(e) => {
                  if (!hasBuffer || isRecording) return;
                  isDraggingCanvasRef.current = true;
                  seekAtClientX(e.clientX, e.currentTarget.getBoundingClientRect());
                }}
                onPointerMove={handleCanvasPointerMove}
                onPointerUp={() => {
                  isDraggingCanvasRef.current = false;
                }}
                onPointerLeave={() => {
                  isDraggingCanvasRef.current = false;
                  setHoverInfo(null);
                }}
                className="w-full h-[180px] block cursor-crosshair touch-none"
              />

              {!hasBuffer && !isRecording && (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-6 pointer-events-none bg-white/80 dark:bg-[#131314]/85">
                  <p className="text-xs font-semibold text-slate-900 dark:text-[#E3E3E3]">
                    {s.pcmEmptyStateTitle}
                  </p>
                  <p className="mt-1 text-[11px] text-slate-500 dark:text-[#9AA0A6] max-w-md">
                    {s.pcmEmptyStateBody}
                  </p>
                </div>
              )}

              {isRecording && (
                <div className="px-3 py-1.5 border-t border-slate-200 dark:border-white/[0.06] text-[11px] text-rose-600 dark:text-[#F2B8B5]">
                  {s.pcmLiveCaptureHint}
                </div>
              )}
            </div>

            {hasBuffer && zoomFactor > 1 && (
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={viewOffsetRatio}
                aria-label="Waveform pan offset"
                onChange={(e) => setViewOffsetRatio(Number(e.target.value))}
                className="w-full accent-blue-600 dark:accent-[#A8C7FA]"
              />
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-[#9AA0A6]">
              <span>{s.pcmScrubHint}</span>
              {hoverInfo ? (
                <span
                  dir="ltr"
                  className="font-mono tabular-nums text-slate-800 dark:text-[#E3E3E3]"
                >
                  t={hoverInfo.timeSec.toFixed(3)}s · #{hoverInfo.sampleIdx.toLocaleString()} ·
                  min={hoverInfo.min.toFixed(3)} · max={hoverInfo.max.toFixed(3)}
                </span>
              ) : (
                hasBuffer && (
                  <div className="flex items-center gap-3 font-mono tabular-nums">
                    <span className="inline-flex items-center gap-1">
                      <span className="w-2.5 h-2 rounded-xs bg-blue-600 dark:bg-[#A8C7FA]" />
                      {s.pcmViewNormalized}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="w-2.5 h-2 rounded-xs bg-slate-400 dark:bg-[#9AA0A6]/60" />
                      {s.pcmViewRaw}
                    </span>
                    {applyNormalization && (
                      <span
                        dir="ltr"
                        className="inline-flex items-center gap-1 text-emerald-700 dark:text-[#81C995]"
                      >
                        ±{Math.abs(targetPeakDbfs).toFixed(1)} dBFS ({targetPeakLinear.toFixed(3)})
                      </span>
                    )}
                  </div>
                )
              )}
            </div>

            {/* Playback Controls */}
            {hasBuffer && (
              <div className="pt-1 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 dark:border-white/[0.06]">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handlePlayTrack('normalized')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                      playbackTrack === 'normalized' && isPlaying
                        ? 'bg-blue-600 dark:bg-[#A8C7FA] text-white dark:text-[#062E6F] border-transparent'
                        : 'bg-white dark:bg-[#1E1F20] text-slate-800 dark:text-[#E3E3E3] border-slate-200 dark:border-white/[0.08]'
                    }`}
                  >
                    {playbackTrack === 'normalized' && isPlaying ? (
                      <Pause className="w-3.5 h-3.5" />
                    ) : (
                      <Play className="w-3.5 h-3.5" />
                    )}
                    <span>{s.pcmPlayNormalizedBtn}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handlePlayTrack('raw')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                      playbackTrack === 'raw' && isPlaying
                        ? 'bg-amber-600 text-white border-transparent'
                        : 'bg-white dark:bg-[#1E1F20] text-slate-800 dark:text-[#E3E3E3] border-slate-200 dark:border-white/[0.08]'
                    }`}
                  >
                    {playbackTrack === 'raw' && isPlaying ? (
                      <Pause className="w-3.5 h-3.5" />
                    ) : (
                      <Play className="w-3.5 h-3.5" />
                    )}
                    <span>{s.pcmPlayRawBtn}</span>
                  </button>
                </div>

                <span
                  dir="ltr"
                  className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-[#9AA0A6]"
                >
                  {formatPreciseSeconds(currentTime)} /{' '}
                  {formatPreciseSeconds(durationSec || outputMetrics?.durationSeconds || 0)}
                </span>

                {activeAudioUrl && (
                  <audio
                    ref={audioRef}
                    src={activeAudioUrl}
                    preload="metadata"
                    onLoadedMetadata={(e) =>
                      setDurationSec(e.currentTarget.duration || 0)
                    }
                    onTimeUpdate={(e) =>
                      setCurrentTime(e.currentTarget.currentTime || 0)
                    }
                    onPlay={() => setIsPlaying(true)}
                    onPause={() => setIsPlaying(false)}
                    onEnded={() => {
                      setIsPlaying(false);
                      setCurrentTime(0);
                    }}
                    className="hidden"
                  />
                )}
              </div>
            )}
          </div>

          {/* Normalization Controls & 7-Point Verification Matrix */}
          {hasBuffer && rawMetrics && outputMetrics && report && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Left Column: Normalization Controls & Raw vs Output Comparison */}
              <div className="rounded-2xl bg-slate-50 dark:bg-[#131314] border border-slate-200 dark:border-white/[0.08] p-4 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-slate-900 dark:text-[#E3E3E3] flex items-center gap-1.5">
                    <Sliders className="w-3.5 h-3.5 text-blue-600 dark:text-[#A8C7FA]" />
                    <span>{s.pcmNormalizationToggleLabel}</span>
                  </h3>
                  <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-[#E3E3E3] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={applyNormalization}
                      onChange={(e) => setApplyNormalization(e.target.checked)}
                      className="rounded border-slate-300 dark:border-white/25 accent-blue-600"
                    />
                    <span>{applyNormalization ? 'ON' : 'OFF'}</span>
                  </label>
                </div>

                {/* Target Peak Ceiling Presets & Fine Slider */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-600 dark:text-[#9AA0A6]">
                      {s.pcmTargetPeakLabel}
                    </span>
                    <span
                      dir="ltr"
                      className="font-mono tabular-nums font-medium text-slate-900 dark:text-[#E3E3E3]"
                    >
                      {targetPeakDbfs.toFixed(1)} dBFS ({targetPeakLinear.toFixed(3)})
                    </span>
                  </div>

                  <div dir="ltr" className="grid grid-cols-4 gap-1.5">
                    {[-0.5, -1.0, -3.0, -6.0].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        disabled={!applyNormalization}
                        onClick={() => setTargetPeakDbfs(preset)}
                        className={`py-1.5 rounded-lg text-[11px] font-mono tabular-nums border transition-colors disabled:opacity-45 ${
                          Math.abs(targetPeakDbfs - preset) < 0.05
                            ? 'bg-blue-600 dark:bg-[#A8C7FA] text-white dark:text-[#062E6F] border-transparent font-semibold'
                            : 'bg-white dark:bg-[#1E1F20] text-slate-700 dark:text-[#C4C7C5] border-slate-200 dark:border-white/[0.08]'
                        }`}
                      >
                        {preset.toFixed(1)} dB
                      </button>
                    ))}
                  </div>

                  <input
                    dir="ltr"
                    type="range"
                    min={-12}
                    max={0}
                    step={0.5}
                    disabled={!applyNormalization}
                    value={targetPeakDbfs}
                    aria-label={s.pcmTargetPeakLabel}
                    onChange={(e) => setTargetPeakDbfs(Number(e.target.value))}
                    className="w-full accent-blue-600 dark:accent-[#A8C7FA] disabled:opacity-45"
                  />
                </div>

                <label className="flex items-center justify-between gap-2 text-xs text-slate-700 dark:text-[#E3E3E3] cursor-pointer">
                  <span>{s.pcmRemoveDcLabel}</span>
                  <input
                    type="checkbox"
                    disabled={!applyNormalization}
                    checked={removeDcOffset}
                    onChange={(e) => setRemoveDcOffset(e.target.checked)}
                    className="rounded border-slate-300 dark:border-white/25 accent-blue-600"
                  />
                </label>

                {/* Applied Transforms Readout */}
                <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-200 dark:border-white/[0.06] text-xs">
                  <div className="p-2.5 rounded-xl bg-white dark:bg-[#1E1F20] border border-slate-200 dark:border-white/[0.06]">
                    <div className="text-[11px] text-slate-500 dark:text-[#9AA0A6]">
                      {s.pcmMetricAppliedGain}
                    </div>
                    <div
                      dir="ltr"
                      className="mt-0.5 font-mono font-semibold tabular-nums text-slate-900 dark:text-[#E3E3E3] text-start"
                    >
                      {normalizedResult.appliedGainDb >= 0 ? '+' : ''}
                      {normalizedResult.appliedGainDb.toFixed(2)} dB
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-white dark:bg-[#1E1F20] border border-slate-200 dark:border-white/[0.06]">
                    <div className="text-[11px] text-slate-500 dark:text-[#9AA0A6]">
                      {s.pcmMetricRemovedDc}
                    </div>
                    <div
                      dir="ltr"
                      className="mt-0.5 font-mono font-semibold tabular-nums text-slate-900 dark:text-[#E3E3E3] text-start"
                    >
                      {normalizedResult.removedDcOffset.toFixed(5)}
                    </div>
                  </div>
                </div>

                {/* Before / After Comparison Table */}
                <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-white/[0.08] bg-white dark:bg-[#1E1F20]">
                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-white/[0.08] text-slate-500 dark:text-[#9AA0A6] text-[11px]">
                        <th className="px-3 py-2 text-start font-medium">
                          {s.pcmMetricColumnLabel}
                        </th>
                        <th className="px-3 py-2 text-end font-medium">{s.pcmMetricRaw}</th>
                        <th className="px-3 py-2 text-end font-medium">
                          {s.pcmMetricNormalized}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-white/[0.06] font-mono tabular-nums">
                      <tr>
                        <td className="px-3 py-1.5 font-sans text-slate-600 dark:text-[#9AA0A6]">
                          {s.pcmMetricPeak}
                        </td>
                        <td dir="ltr" className="px-3 py-1.5 text-end text-slate-700 dark:text-[#C4C7C5]">
                          {rawMetrics.peakAmplitude.toFixed(4)} ({linearToDbfs(rawMetrics.peakAmplitude)} dB)
                        </td>
                        <td dir="ltr" className="px-3 py-1.5 text-end font-semibold text-slate-900 dark:text-[#E3E3E3]">
                          {outputMetrics.peakAmplitude.toFixed(4)} ({linearToDbfs(outputMetrics.peakAmplitude)} dB)
                        </td>
                      </tr>
                      <tr>
                        <td className="px-3 py-1.5 font-sans text-slate-600 dark:text-[#9AA0A6]">
                          {s.pcmMetricRmsDb}
                        </td>
                        <td dir="ltr" className="px-3 py-1.5 text-end text-slate-700 dark:text-[#C4C7C5]">
                          {rawMetrics.rmsDb.toFixed(2)} dBFS
                        </td>
                        <td dir="ltr" className="px-3 py-1.5 text-end font-semibold text-slate-900 dark:text-[#E3E3E3]">
                          {outputMetrics.rmsDb.toFixed(2)} dBFS
                        </td>
                      </tr>
                      <tr>
                        <td className="px-3 py-1.5 font-sans text-slate-600 dark:text-[#9AA0A6]">
                          {s.pcmMetricDcOffset}
                        </td>
                        <td dir="ltr" className="px-3 py-1.5 text-end text-slate-700 dark:text-[#C4C7C5]">
                          {rawMetrics.dcOffset.toFixed(5)}
                        </td>
                        <td dir="ltr" className="px-3 py-1.5 text-end font-semibold text-slate-900 dark:text-[#E3E3E3]">
                          {outputMetrics.dcOffset.toFixed(5)}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-3 py-1.5 font-sans text-slate-600 dark:text-[#9AA0A6]">
                          {s.pcmMetricClipped}
                        </td>
                        <td dir="ltr" className="px-3 py-1.5 text-end text-slate-700 dark:text-[#C4C7C5]">
                          {rawMetrics.clippedSamples}
                        </td>
                        <td dir="ltr" className="px-3 py-1.5 text-end font-semibold text-slate-900 dark:text-[#E3E3E3]">
                          {outputMetrics.clippedSamples}
                        </td>
                      </tr>
                      <tr>
                        <td className="px-3 py-1.5 font-sans text-slate-600 dark:text-[#9AA0A6]">
                          {s.pcmMetricBytes}
                        </td>
                        <td dir="ltr" className="px-3 py-1.5 text-end text-slate-700 dark:text-[#C4C7C5]">
                          {rawMetrics.wavByteLength.toLocaleString()} B
                        </td>
                        <td dir="ltr" className="px-3 py-1.5 text-end font-semibold text-slate-900 dark:text-[#E3E3E3]">
                          {outputMetrics.wavByteLength.toLocaleString()} B
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Right Column: Objective RIFF / 16kHz PCM Technical Readout & Title */}
              <div className="rounded-2xl bg-slate-50 dark:bg-[#131314] border border-slate-200 dark:border-white/[0.08] p-4 space-y-3 flex flex-col justify-between">
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-slate-900 dark:text-[#E3E3E3]">
                      {s.pcmVerificationTitle}
                    </h3>
                  </div>

                  <div className="rounded-xl border border-slate-200 dark:border-white/[0.08] bg-white dark:bg-[#1E1F20] divide-y divide-slate-200 dark:divide-white/[0.06]">
                    {verificationChecks.map((chk) => (
                      <div
                        key={chk.id}
                        className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                      >
                        <span className="text-slate-600 dark:text-[#9AA0A6] truncate">
                          {chk.label}
                        </span>
                        <span
                          dir="ltr"
                          className="font-mono text-[11px] tabular-nums shrink-0 text-slate-900 dark:text-[#E3E3E3] font-medium"
                        >
                          {chk.actual}
                        </span>
                      </div>
                    ))}
                  </div>

                  {report.issues.length > 0 && (
                    <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-[#2A2215] border border-amber-200 dark:border-amber-400/25 text-[11px] text-amber-800 dark:text-amber-200 space-y-0.5">
                      {report.issues.map((issue, idx) => (
                        <div key={`pcm-issue-${idx}`}>{issue}</div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="pt-2 border-t border-slate-200 dark:border-white/[0.06] space-y-2">
                  <label
                    htmlFor="pcm-clip-title-input"
                    className="block text-[11px] font-medium text-slate-600 dark:text-[#9AA0A6]"
                  >
                    {s.pcmSourceTitleLabel}
                  </label>
                  <input
                    id="pcm-clip-title-input"
                    dir="auto"
                    type="text"
                    value={clipTitle}
                    onChange={(e) => setClipTitle(e.target.value)}
                    className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-[#1E1F20] border border-slate-200 dark:border-white/[0.08] text-xs text-slate-900 dark:text-[#E3E3E3] focus:outline-none focus:border-blue-500 dark:focus:border-[#A8C7FA]"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Bottom Footer Actions */}
        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-white/[0.08] flex flex-wrap items-center justify-between gap-2 shrink-0 bg-slate-50/70 dark:bg-[#18191B]">
          <button
            type="button"
            disabled={!outputWavBytes}
            onClick={handleDownloadWav}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-[#1E1F20] hover:bg-slate-100 dark:hover:bg-[#28292C] border border-slate-200 dark:border-white/[0.1] text-xs font-medium text-slate-800 dark:text-[#E3E3E3] disabled:opacity-45"
          >
            <Download className="w-3.5 h-3.5 text-blue-600 dark:text-[#A8C7FA]" />
            <span>{s.pcmDownloadWavBtn}</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-medium text-slate-600 dark:text-[#9AA0A6] hover:bg-slate-200/60 dark:hover:bg-white/[0.06]"
            >
              {t.cancel}
            </button>
            <button
              type="button"
              disabled={!hasBuffer || isSaving || isRecording}
              onClick={() => void handleSaveToWorkspace()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 dark:bg-[#A8C7FA] text-white dark:text-[#062E6F] text-xs font-medium hover:opacity-95 disabled:opacity-45"
            >
              {isSaving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Plus className="w-3.5 h-3.5" />
              )}
              <span>{s.pcmSaveSourceBtn}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

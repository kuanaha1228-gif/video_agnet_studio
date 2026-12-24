import { useEffect, useMemo, useRef } from 'react';
import { Download, Loader2, Pause, Play, SkipBack, SkipForward, Sparkles, Square } from 'lucide-react';
import type { AssetItem, CutItem, MotionJob, ShotItem } from '../../shared/types';
import { withAuthQuery } from '../api';

export interface TimelineEntry {
  shot: ShotItem;
  timelineStart: number;
  timelineEnd: number;
  duration: number;
}

const NARRATION_LEAD_IN_SEC = 0.12;
const NARRATION_BREATH_PAD_SEC = 0.55;

export function buildClientLayout(cut: CutItem): TimelineEntry[] {
  let cursor = 0;
  return cut.shots.map((shot) => {
    const baseDur =
      shot.kind === 'motion_showreel'
        ? Math.max(0.5, shot.motionDuration || 4)
        : Math.max(0.5, Math.round((shot.sourceOut - shot.sourceIn) * 1000) / 1000);
    const voiceNeeded =
      shot.generatedAudioDuration && shot.generatedAudioDuration > 0
        ? shot.generatedAudioDuration + NARRATION_BREATH_PAD_SEC
        : 0;
    const duration = Math.round(Math.max(baseDur, voiceNeeded) * 1000) / 1000;
    const start = Math.round(cursor * 1000) / 1000;
    cursor += duration;
    const end = Math.round(cursor * 1000) / 1000;
    return { shot, timelineStart: start, timelineEnd: end, duration };
  });
}

function fmtTimecode(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rem = Math.floor(s % 60);
  const cs = Math.floor((s - Math.floor(s)) * 100);
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

interface PreviewPlayerProps {
  projectId: string;
  assets: AssetItem[];
  cut: CutItem;
  wholeMotionJob: MotionJob | null;
  targetSpec: { width: number; height: number; fps: number };
  currentTime: number;
  playing: boolean;
  onTimeChange: (t: number) => void;
  onTogglePlay: (next?: boolean) => void;
  onCancelWholeMotion: () => Promise<void>;
}

export function PreviewPlayer({
  projectId,
  assets,
  cut,
  wholeMotionJob,
  targetSpec,
  currentTime,
  playing,
  onTimeChange,
  onTogglePlay,
  onCancelWholeMotion,
}: PreviewPlayerProps) {
  const assetMap = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const lastSrcRef = useRef<string>('');
  const rafRef = useRef<number>(0);

  const layout = useMemo(() => buildClientLayout(cut), [cut]);
  const totalDuration = layout.length > 0 ? layout[layout.length - 1].timelineEnd : 0;

  const activeEntry = useMemo(() => {
    if (layout.length === 0) return null;
    return (
      layout.find((e) => currentTime >= e.timelineStart && currentTime < e.timelineEnd) ??
      layout[layout.length - 1]
    );
  }, [layout, currentTime]);

  const activeSubtitle = useMemo(() => {
    if (!activeEntry) return '';
    const rel = currentTime - activeEntry.timelineStart;
    const chunks = activeEntry.shot.generatedChunks;
    if (chunks && chunks.length > 0) {
      const voiceRel = rel - NARRATION_LEAD_IN_SEC;
      const hit = chunks.find((c) => voiceRel >= c.startOffset && voiceRel <= c.endOffset + 0.08);
      return hit?.text || '';
    }
    const subs = activeEntry.shot.subtitles;
    if (subs && subs.length > 0) {
      const idx = Math.min(subs.length - 1, Math.floor((rel / Math.max(0.1, activeEntry.duration)) * subs.length));
      return subs[Math.max(0, idx)] || '';
    }
    return '';
  }, [activeEntry, currentTime]);

  const activeAsset = activeEntry?.shot.assetId ? assetMap.get(activeEntry.shot.assetId) : null;
  const activeIsImage = activeEntry?.shot.kind === 'video_clip' && activeAsset?.kind === 'image';

  const activeVideoSrc = useMemo(() => {
    if (!activeEntry || activeIsImage) return '';
    if (activeEntry.shot.kind === 'motion_showreel') {
      return withAuthQuery(activeEntry.shot.motionVideoUrl || '');
    }
    return activeEntry.shot.assetId
      ? withAuthQuery(`/api/projects/${encodeURIComponent(projectId)}/media/${activeEntry.shot.assetId}`)
      : '';
  }, [activeEntry, activeIsImage, projectId]);

  const activeImageSrc = useMemo(() => {
    if (!activeEntry || !activeIsImage || !activeEntry.shot.assetId) return '';
    return withAuthQuery(`/api/projects/${encodeURIComponent(projectId)}/media/${activeEntry.shot.assetId}`);
  }, [activeEntry, activeIsImage, projectId]);

  // Sync video element source & seek position
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !activeEntry) return;

    const targetOffset =
      activeEntry.shot.kind === 'motion_showreel'
        ? Math.max(0, currentTime - activeEntry.timelineStart)
        : activeEntry.shot.sourceIn + Math.max(0, currentTime - activeEntry.timelineStart);

    if (activeVideoSrc !== lastSrcRef.current) {
      lastSrcRef.current = activeVideoSrc;
      if (activeVideoSrc) {
        v.src = activeVideoSrc;
        v.currentTime = targetOffset;
        if (playing) {
          void v.play().catch(() => {});
        }
      } else {
        v.removeAttribute('src');
        v.load();
      }
      return;
    }

    if (activeVideoSrc && Math.abs(v.currentTime - targetOffset) > (playing ? 0.35 : 0.06)) {
      v.currentTime = targetOffset;
    }

    if (playing && activeVideoSrc && v.paused) {
      void v.play().catch(() => {});
    } else if (!playing && !v.paused) {
      v.pause();
    }
  }, [activeEntry, activeVideoSrc, currentTime, playing]);

  // Master clock driven by mixed audio (if present) or performance.now()
  useEffect(() => {
    const audio = audioRef.current;
    if (!playing || totalDuration <= 0) {
      if (audio && !audio.paused) audio.pause();
      cancelAnimationFrame(rafRef.current);
      return;
    }

    let startPerf = performance.now();
    let baseTime = currentTime >= totalDuration - 0.05 ? 0 : currentTime;

    if (audio && cut.mixedAudioUrl) {
      audio.currentTime = baseTime;
      void audio.play().catch(() => {});
    }

    const tick = () => {
      let nextTime: number;
      if (audio && cut.mixedAudioUrl && !audio.paused) {
        nextTime = audio.currentTime;
      } else {
        nextTime = baseTime + (performance.now() - startPerf) / 1000;
      }

      if (nextTime >= totalDuration) {
        onTimeChange(totalDuration);
        onTogglePlay(false);
        return;
      }

      onTimeChange(nextTime);
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafRef.current);
      if (audio && !audio.paused) audio.pause();
    };
  }, [playing, cut.mixedAudioUrl, totalDuration]);

  // Seek audio when scrubbing while paused
  useEffect(() => {
    const audio = audioRef.current;
    if (!playing && audio && cut.mixedAudioUrl && Math.abs(audio.currentTime - currentTime) > 0.08) {
      audio.currentTime = Math.min(currentTime, audio.duration || currentTime);
    }
  }, [currentTime, playing, cut.mixedAudioUrl]);

  const isPortrait = targetSpec.height > targetSpec.width;

  // Whole-video motion-showreel mode: live progress & logs while generating
  if (cut.motionMode && (cut.wholeMotionStatus === 'running' || cut.wholeMotionStatus === 'queued')) {
    return (
      <div className="monitor-wrap">
        <div
          className={`monitor-frame ${isPortrait ? 'portrait' : ''}`}
          style={{
            padding: 24,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 12,
            background: 'radial-gradient(circle at 50% 35%, rgba(168,85,247,0.16), #090a0f 75%)',
          }}
        >
          <Loader2 size={36} color="#c084fc" className="spin" />
          <div style={{ fontSize: 15, fontWeight: 700, color: '#f3e8ff' }}>
            正在执行整片制作流水线（旁白 → 裁切素材 → motion-showreel）
          </div>
          <div style={{ fontSize: 12.5, color: '#22d3ee', textAlign: 'center', maxWidth: 560, fontWeight: 500 }}>
            {wholeMotionJob?.stage || '正在初始化整片制作任务...'}
          </div>
          {wholeMotionJob && wholeMotionJob.logs.length > 0 && (
            <div
              className="scroller mono"
              style={{
                width: '92%',
                maxHeight: 190,
                overflowY: 'auto',
                padding: '8px 10px',
                borderRadius: 8,
                background: 'rgba(0,0,0,0.6)',
                border: '1px solid rgba(192,132,252,0.3)',
                fontSize: 11,
                color: '#cbd5e1',
                textAlign: 'left',
              }}
            >
              {wholeMotionJob.logs.slice(-16).map((line, i) => (
                <div key={i}>{line}</div>
              ))}
            </div>
          )}
          <button
            type="button"
            className="btn btn-stop btn-sm"
            onClick={() => void onCancelWholeMotion()}
          >
            <Square size={12} fill="currentColor" /> 停止整片生成任务
          </button>
        </div>
      </div>
    );
  }

  // Whole-video motion-showreel error view
  if (cut.motionMode && cut.wholeMotionStatus === 'error') {
    return (
      <div className="monitor-wrap">
        <div
          className={`monitor-frame ${isPortrait ? 'portrait' : ''}`}
          style={{
            padding: 24,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
          }}
        >
          <div style={{ fontSize: 15, fontWeight: 700, color: '#fb7185' }}>
            整片 motion-showreel 制作中断
          </div>
          <div
            className="scroller mono"
            style={{
              width: '90%',
              maxHeight: 170,
              overflowY: 'auto',
              padding: 10,
              borderRadius: 8,
              background: 'rgba(244,63,94,0.1)',
              border: '1px solid rgba(244,63,94,0.35)',
              fontSize: 11.5,
              color: '#fecdd3',
              whiteSpace: 'pre-wrap',
            }}
          >
            {cut.wholeMotionError || wholeMotionJob?.error || '未知错误'}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            请切回「分镜审批表」重新点击「确认分镜并整体调用 SKILL 生成整片」重试。
          </div>
        </div>
      </div>
    );
  }

  // Whole-video motion-showreel finished MP4 player
  if (cut.motionMode && cut.wholeMotionStatus === 'done' && cut.wholeMotionVideoUrl) {
    return (
      <div className="monitor-wrap">
        <div className={`monitor-frame ${isPortrait ? 'portrait' : ''}`}>
          <video
            src={withAuthQuery(cut.wholeMotionVideoUrl)}
            className="monitor-video"
            controls
            playsInline
            style={{ background: '#000' }}
          />
          <div style={{ position: 'absolute', top: 10, left: 10, pointerEvents: 'none' }}>
            <span className="badge badge-violet">
              <Sparkles size={11} /> motion-showreel 整片成片预览
            </span>
          </div>
        </div>
        <div className="monitor-controls">
          <span style={{ fontSize: 12, color: '#34d399' }}>整片动效成片已生成，可直接播放审片</span>
          <a
            href={withAuthQuery(cut.wholeMotionVideoUrl)}
            download
            className="btn btn-sm btn-emerald"
            style={{ textDecoration: 'none' }}
          >
            <Download size={13} /> 直接下载成片 MP4
          </a>
        </div>
      </div>
    );
  }

  // Standard multi-clip preview player
  return (
    <div className="monitor-wrap">
      {cut.mixedAudioUrl && <audio ref={audioRef} src={withAuthQuery(cut.mixedAudioUrl)} preload="auto" />}

      <div className={`monitor-frame ${isPortrait ? 'portrait' : ''}`}>
        {activeImageSrc ? (
          <img src={activeImageSrc} alt={activeEntry?.shot.title || 'preview'} className="monitor-video" />
        ) : activeVideoSrc ? (
          <video ref={videoRef} className="monitor-video" muted playsInline preload="auto" />
        ) : activeEntry ? (
          <div style={{ textAlign: 'center', padding: 24, maxWidth: 420 }}>
            <Sparkles size={34} color="#c084fc" />
            <div style={{ fontSize: 15, fontWeight: 600, marginTop: 10, color: '#e9d5ff' }}>
              {activeEntry.shot.screenText || activeEntry.shot.title}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 6 }}>
              {activeEntry.shot.motionPrompt || '纯图形/数据动效镜头（将在整片调用 motion-showreel 后呈现完整动效）'}
            </div>
          </div>
        ) : (
          <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>
            请先在分镜表确认并生成预览
          </div>
        )}

        {activeSubtitle && (
          <div className="subtitle-overlay">
            <span className="subtitle-text">{activeSubtitle}</span>
          </div>
        )}

        {activeEntry && (
          <div
            style={{
              position: 'absolute',
              top: 10,
              left: 10,
              display: 'flex',
              gap: 6,
              pointerEvents: 'none',
            }}
          >
            <span className="badge badge-cyan">{activeEntry.shot.title}</span>
            {!cut.mixedAudioUrl && cut.shots.length > 0 && (
              <span className="badge badge-amber">尚未点击确认分镜生成</span>
            )}
          </div>
        )}
      </div>

      <div className="monitor-controls">
        <button
          type="button"
          className="btn btn-icon btn-sm"
          onClick={() => {
            onTogglePlay(false);
            onTimeChange(0);
          }}
          title="回到开头"
        >
          <SkipBack size={14} />
        </button>

        <button
          type="button"
          className="btn btn-primary btn-sm"
          style={{ minWidth: 82 }}
          disabled={totalDuration <= 0}
          onClick={() => {
            if (currentTime >= totalDuration - 0.05) onTimeChange(0);
            onTogglePlay(!playing);
          }}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
          {playing ? '暂停' : '播放预览'}
        </button>

        <button
          type="button"
          className="btn btn-icon btn-sm"
          disabled={layout.length === 0}
          onClick={() => {
            const idx = layout.findIndex((e) => e.shot.id === activeEntry?.shot.id);
            const next = layout[Math.min(layout.length - 1, idx + 1)];
            if (next) onTimeChange(next.timelineStart);
          }}
          title="下一镜头"
        >
          <SkipForward size={14} />
        </button>

        <span className="mono" style={{ fontSize: 12, color: 'var(--text-primary)', minWidth: 132, textAlign: 'center' }}>
          {fmtTimecode(currentTime)} <span style={{ color: 'var(--text-muted)' }}>/ {fmtTimecode(totalDuration)}</span>
        </span>
      </div>
    </div>
  );
}

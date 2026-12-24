import { useEffect, useId, useRef, useState } from 'react';
import { CheckCircle2, Download, Film, X } from 'lucide-react';
import type { ExportJob } from '../../shared/types';
import { api, withAuthQuery } from '../api';

interface ExportModalProps {
  open: boolean;
  projectId: string;
  cutId: string;
  cutName: string;
  targetSpec: { width: number; height: number; fps: number };
  pendingAudioCount: number;
  wholeMotionPending: boolean;
  wholeMotionVideoUrl?: string | null;
  wholeMotionVideoPath?: string | null;
  onGenerateFirst: () => Promise<void>;
  onClose: () => void;
  onExportDone: () => void;
}

export function ExportModal({
  open,
  projectId,
  cutId,
  cutName,
  targetSpec,
  pendingAudioCount,
  wholeMotionPending,
  wholeMotionVideoUrl,
  wholeMotionVideoPath,
  onGenerateFirst,
  onClose,
  onExportDone,
}: ExportModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [burnSubtitles, setBurnSubtitles] = useState(true);
  const [job, setJob] = useState<ExportJob | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setError(null);
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fallback for browsers without native closedby support
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    const onClick = (event: MouseEvent) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) dialog.close();
    };
    dialog.addEventListener('click', onClick);
    return () => dialog.removeEventListener('click', onClick);
  }, []);

  useEffect(() => {
    if (!job || (job.status !== 'running' && job.status !== 'queued')) return;
    const timer = window.setInterval(async () => {
      try {
        const res = await api.getExportJob(job.jobId);
        setJob(res.job);
        if (res.job.status === 'done') {
          onExportDone();
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }, 900);
    return () => window.clearInterval(timer);
  }, [job, onExportDone]);

  async function handleStartExport() {
    setError(null);
    try {
      const res = await api.startExport(projectId, cutId, burnSubtitles);
      setJob(res.job);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="studio-dialog"
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby={titleId}
      onClose={onClose}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <strong id={titleId} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Film size={16} color="#22d3ee" /> 导出成片 MP4 · {cutName}
          </strong>
          <button type="button" className="btn btn-icon" onClick={() => dialogRef.current?.close()} aria-label="关闭">
            <X size={15} />
          </button>
        </div>

        <div className="dialog-body">
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <span className="badge badge-cyan mono">
              {targetSpec.width} × {targetSpec.height}
            </span>
            <span className="badge mono">{targetSpec.fps} FPS</span>
            <span className="badge">H.264 + AAC 48kHz (-14 LUFS)</span>
          </div>

          {wholeMotionVideoUrl && (
            <div
              style={{
                padding: '11px 12px',
                borderRadius: 9,
                background: 'var(--accent-emerald-soft)',
                border: '1px solid rgba(16, 185, 129, 0.4)',
                color: '#d1fae5',
                fontSize: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div>motion-showreel 已生成完整动效成片 MP4，无需二次转码，可直接下载：</div>
              {wholeMotionVideoPath && (
                <div className="mono" style={{ fontSize: 11, color: '#a7f3d0', wordBreak: 'break-all' }}>
                  {wholeMotionVideoPath}
                </div>
              )}
              <div style={{ display: 'flex', gap: 8 }}>
                <a href={withAuthQuery(wholeMotionVideoUrl)} download className="btn btn-sm btn-emerald" style={{ textDecoration: 'none' }}>
                  <Download size={13} /> 直接下载 motion-showreel 成片
                </a>
              </div>
            </div>
          )}

          {(pendingAudioCount > 0 || wholeMotionPending) && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 9,
                background: 'var(--accent-amber-soft)',
                border: '1px solid rgba(245, 158, 11, 0.45)',
                color: '#fde68a',
                fontSize: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div>
                检测到尚未完成生成：
                {pendingAudioCount > 0 ? ` ${pendingAudioCount} 段旁白未合成` : ''}
                {wholeMotionPending ? ' 整片 motion-showreel 动画尚未生成完成' : ''}
                。建议先完成生成并预览后再导出。
              </div>
              <div>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    dialogRef.current?.close();
                    void onGenerateFirst();
                  }}
                >
                  先点击「确认分镜并生成」
                </button>
              </div>
            </div>
          )}

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 12.5 }}>
            <input
              type="checkbox"
              checked={burnSubtitles}
              onChange={(e) => setBurnSubtitles(e.target.checked)}
              disabled={job?.status === 'running' || job?.status === 'queued'}
            />
            <span>烧录宣传片高对比描边硬字幕（与旁白毫秒对齐）</span>
          </label>

          {job && (
            <div
              style={{
                padding: 12,
                borderRadius: 9,
                background: 'var(--bg-canvas)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span>{job.stage}</span>
                <span className="mono">{job.progress}%</span>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${job.progress}%` }} />
              </div>

              {job.status === 'done' && job.outputUrl && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#34d399', fontSize: 12.5 }}>
                    <CheckCircle2 size={15} /> 成片已生成完毕！
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)', wordBreak: 'break-all' }}>
                    本地路径：{job.outputPath}
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <a
                      href={withAuthQuery(job.outputUrl)}
                      download
                      className="btn btn-emerald"
                      style={{ textDecoration: 'none' }}
                    >
                      <Download size={14} /> 下载 MP4
                    </a>
                    <a
                      href={withAuthQuery(job.outputUrl)}
                      target="_blank"
                      rel="noreferrer"
                      className="btn"
                      style={{ textDecoration: 'none' }}
                    >
                      新标签页播放验证
                    </a>
                  </div>
                </div>
              )}

              {job.status === 'error' && (
                <div style={{ color: '#fb7185', fontSize: 12, whiteSpace: 'pre-wrap' }}>{job.error}</div>
              )}
            </div>
          )}

          {error && <div style={{ color: '#fb7185', fontSize: 12 }}>{error}</div>}
        </div>

        <div className="dialog-footer">
          <button type="button" className="btn" onClick={() => dialogRef.current?.close()}>
            关闭
          </button>
          <button
            type="button"
            className="btn btn-emerald"
            onClick={handleStartExport}
            disabled={job?.status === 'running' || job?.status === 'queued'}
          >
            <Film size={14} />{' '}
            {job?.status === 'queued'
              ? '排队等待中...'
              : job?.status === 'running'
                ? '正在渲染合成...'
                : '开始导出 MP4'}
          </button>
        </div>
      </div>
    </dialog>
  );
}

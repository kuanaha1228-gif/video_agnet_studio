import { useMemo, useState } from 'react';
import { Check, CheckCircle2, Copy, Film, Loader2, Sparkles, Volume2 } from 'lucide-react';
import type { AssetItem, CutItem } from '../../shared/types';
import { withAuthQuery } from '../api';
import { buildClientLayout } from './PreviewPlayer';

interface StoryboardViewProps {
  cut: CutItem;
  assets: AssetItem[];
  enableMotionSkill: boolean;
  generating: boolean;
  onConfirmGenerate: () => Promise<void>;
}

function fmtSecRange(start: number, end: number): string {
  const s = Math.round(start * 10) / 10;
  const e = Math.round(end * 10) / 10;
  return `${s}—${e} 秒`;
}

export function StoryboardView({
  cut,
  assets,
  enableMotionSkill,
  generating,
  onConfirmGenerate,
}: StoryboardViewProps) {
  const [copied, setCopied] = useState(false);
  const assetMap = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);
  const layout = useMemo(() => buildClientLayout(cut), [cut]);
  const totalDur = layout.length > 0 ? layout[layout.length - 1].timelineEnd : 0;

  const isWholeMotion = Boolean(enableMotionSkill || cut.motionMode);
  const wholeMotionBusy = cut.wholeMotionStatus === 'running' || cut.wholeMotionStatus === 'queued';

  function buildMarkdown(): string {
    const header = '| 时间 | 画面与素材 | 旁白 | 屏幕文字 |\n| --- | --- | --- | --- |';
    const rows = layout.map(({ shot, timelineStart, timelineEnd }) => {
      const asset = shot.assetId ? assetMap.get(shot.assetId) : null;
      const srcInfo = asset
        ? `[${asset.folder}/${asset.name}${asset.kind === 'video' ? ` ${shot.sourceIn}s~${shot.sourceOut}s` : ''}]`
        : '[概念图形/数据动效]';
      const visual = [shot.title, srcInfo, shot.selectionReason, shot.motionPrompt]
        .filter(Boolean)
        .join(' · ')
        .replace(/\|/g, '｜')
        .replace(/\n/g, ' ');
      const narr = (shot.narration || '（无旁白）').replace(/\|/g, '｜').replace(/\n/g, ' ');
      const screen = (shot.screenText || shot.subtitles.join(' / ') || '—')
        .replace(/\|/g, '｜')
        .replace(/\n/g, ' ');
      return `| **${fmtSecRange(timelineStart, timelineEnd)}** | ${visual} | **${narr}** | **${screen}** |`;
    });
    return `${header}\n${rows.join('\n')}`;
  }

  async function handleCopyMarkdown() {
    try {
      await navigator.clipboard.writeText(buildMarkdown());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  }

  if (cut.shots.length === 0) {
    return (
      <div className="empty-state">
        <Film size={40} strokeWidth={1.3} color="#334155" />
        <div style={{ fontSize: 16, fontWeight: 600, color: 'var(--text-primary)' }}>
          上传素材后，在右侧直接对话提出你的宣传片想法
        </div>
        <div style={{ fontSize: 13, maxWidth: 480, color: 'var(--text-secondary)', lineHeight: 1.65 }}>
          AI 会先看懂每张照片与视频的真实画面内容，剔除模糊和重复素材，在这里为你生成一张清晰可读的分镜脚本表。确认没问题后，再一键生成成片并预览。
        </div>
      </div>
    );
  }

  return (
    <div className="script-page scroller">
      <div className="script-container fade-in-up">
        {/* Clean Top Action Bar */}
        <div className="script-topbar">
          <div className="script-meta">
            <span style={{ fontSize: 15, fontWeight: 700 }}>分镜脚本方案</span>
            <span className="badge badge-cyan mono">
              {layout.length} 镜 · 共 {totalDur.toFixed(1)} 秒
            </span>
            {isWholeMotion ? (
              <span className="badge badge-violet">
                <Sparkles size={11} /> 整片调用 motion-showreel 模式
              </span>
            ) : (
              <span className="badge">常规素材剪辑模式</span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button type="button" className="btn btn-sm" onClick={() => void handleCopyMarkdown()}>
              {copied ? <Check size={13} color="#34d399" /> : <Copy size={13} />}
              {copied ? '已复制 Markdown' : '复制 Markdown 表格'}
            </button>

            <button
              type="button"
              className={isWholeMotion ? 'btn btn-violet' : 'btn btn-emerald'}
              disabled={generating || wholeMotionBusy}
              onClick={() => void onConfirmGenerate()}
            >
              {generating || wholeMotionBusy ? (
                <Loader2 size={14} className="spin" />
              ) : isWholeMotion ? (
                <Sparkles size={14} />
              ) : (
                <CheckCircle2 size={14} />
              )}
              {generating
                ? '正在启动生成...'
                : wholeMotionBusy
                  ? '整片制作中（去预览区看日志）'
                  : isWholeMotion
                    ? '确认脚本 · 整体调用 SKILL 生成整片'
                    : '确认脚本 · 生成视频预览'}
            </button>
          </div>
        </div>

        {/* Audio policy concise strip */}
        <div className="policy-note-card">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--text-primary)', fontWeight: 600 }}>
            <Volume2 size={14} color="#22d3ee" /> 音轨方案：
          </span>
          <span>
            原声{cut.audioPolicy.originalAudioMode === 'mute' ? '静音' : cut.audioPolicy.originalAudioMode === 'duck' ? '保留并旁白闪避' : '保留'}
          </span>
          <span>·</span>
          <span>
            {cut.audioPolicy.bgmPath
              ? '已配 BGM'
              : cut.audioPolicy.useSoundStudio
                ? '将由 sound-studio 生成配乐与音效'
                : '无 BGM'}
          </span>
          {cut.audioPolicy.soundDesignPrompt && cut.audioPolicy.useSoundStudio && (
            <>
              <span>·</span>
              <span style={{ color: '#6ee7b7' }}>{cut.audioPolicy.soundDesignPrompt}</span>
            </>
          )}
          {cut.audioPolicy.notes && (
            <>
              <span>·</span>
              <span style={{ color: 'var(--text-secondary)' }}>{cut.audioPolicy.notes}</span>
            </>
          )}
        </div>

        {/* Markdown-Style Editorial Script Table */}
        <div className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                <th style={{ width: '13%' }}>时间</th>
                <th style={{ width: '40%' }}>画面与素材</th>
                <th style={{ width: '27%' }}>旁白</th>
                <th style={{ width: '20%' }}>屏幕文字</th>
              </tr>
            </thead>
            <tbody>
              {layout.map(({ shot, timelineStart, timelineEnd }, idx) => {
                const asset = shot.assetId ? assetMap.get(shot.assetId) : null;
                return (
                  <tr key={shot.id}>
                    <td>
                      <div className="md-time-cell">
                        <span className="md-time-range mono">{fmtSecRange(timelineStart, timelineEnd)}</span>
                        <span className="badge mono" style={{ width: 'fit-content' }}>
                          #{idx + 1} · {(timelineEnd - timelineStart).toFixed(1)}s
                        </span>
                      </div>
                    </td>

                    <td>
                      <div className="md-visual-cell">
                        <div className={`md-thumb ${!asset ? 'is-graphic' : ''}`}>
                          {asset?.thumbUrl ? (
                            <img src={withAuthQuery(asset.thumbUrl)} alt={shot.title} loading="lazy" />
                          ) : (
                            <Sparkles size={18} color="#c084fc" />
                          )}
                        </div>
                        <div className="md-visual-info">
                          <div className="md-shot-title">{shot.title}</div>
                          {asset && (
                            <div className="mono" style={{ fontSize: 11, color: '#22d3ee' }}>
                              {asset.folder} · {asset.kind === 'image' ? '图片' : `${shot.sourceIn}s~${shot.sourceOut}s`}
                            </div>
                          )}
                          {shot.selectionReason && (
                            <div className="md-visual-desc">{shot.selectionReason}</div>
                          )}
                          {shot.motionPrompt && (
                            <div className="md-motion-note">{shot.motionPrompt}</div>
                          )}
                        </div>
                      </div>
                    </td>

                    <td>
                      <div className="md-narration">
                        {shot.narration || <span style={{ color: 'var(--text-muted)' }}>（无旁白）</span>}
                      </div>
                      <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {shot.generatedAudioUrl && (
                          <span className="badge badge-emerald mono" style={{ fontSize: 10 }}>
                            已合成 {shot.generatedAudioDuration?.toFixed(1)}s
                          </span>
                        )}
                        {shot.audioNote && (
                          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{shot.audioNote}</span>
                        )}
                      </div>
                    </td>

                    <td>
                      {shot.screenText ? (
                        <div className="md-screen-text">{shot.screenText}</div>
                      ) : shot.subtitles.length > 0 ? (
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                          {shot.subtitles.join(' / ')}
                        </div>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div style={{ textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
          想改任何一句旁白、调整时长、换配音或替换某段素材？直接在右侧输入框告诉 AI 即可。
        </div>
      </div>
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Brain,
  ChevronDown,
  ChevronUp,
  Eye,
  Film,
  FolderOpen,
  FolderUp,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  Music,
  Send,
  Sparkles,
  Square,
  Upload,
} from 'lucide-react';
import type { AssetItem, ChatMessage } from '../../shared/types';
import { withAuthQuery } from '../api';

interface AiDirectorPanelProps {
  modelName: string;
  assets: AssetItem[];
  assetRoots: string[];
  enableLocalScan: boolean;
  scanning: boolean;
  uploading: boolean;
  uploadProgress: number;
  analyzing: boolean;
  chatHistory: ChatMessage[];
  enableMotionSkill: boolean;
  enableSoundStudio: boolean;
  planning: boolean;
  pendingUserPrompt: string | null;
  streamingStatus: string;
  streamingReasoning: string;
  onUploadFiles: (files: File[]) => Promise<void>;
  onScanFolders: (folders: string[], replace: boolean) => Promise<void>;
  onAnalyzeAssets: (force?: boolean) => Promise<void>;
  onToggleMotionSkill: (next: boolean) => void;
  onToggleSoundStudio: (next: boolean) => void;
  onSendPrompt: (prompt: string) => Promise<void>;
  onAbortPlanning: () => void;
}

const QUICK_PROMPTS = [
  '先看懂全部素材画面，帮我排一版 70 秒企业宣传片脚本，女声配音',
  '把旁白改得更克制高级，像苹果发布会/大厂宣传片口吻',
  '整体压缩到 45 秒，节奏更快更紧凑',
  '保留现场环境声并在旁白出现时自动压低',
];

export function AiDirectorPanel({
  modelName,
  assets,
  assetRoots,
  enableLocalScan,
  scanning,
  uploading,
  uploadProgress,
  analyzing,
  chatHistory,
  enableMotionSkill,
  enableSoundStudio,
  planning,
  pendingUserPrompt,
  streamingStatus,
  streamingReasoning,
  onUploadFiles,
  onScanFolders,
  onAnalyzeAssets,
  onToggleMotionSkill,
  onToggleSoundStudio,
  onSendPrompt,
  onAbortPlanning,
}: AiDirectorPanelProps) {
  const [input, setInput] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(assets.length === 0);
  const [liveThinkOpen, setLiveThinkOpen] = useState(true);
  const [dragOver, setDragOver] = useState(false);
  const [localPathText, setLocalPathText] = useState(
    assetRoots.filter((r) => !r.endsWith('uploads')).join('\n'),
  );
  const [showLocalInput, setShowLocalInput] = useState(false);

  const listRef = useRef<HTMLDivElement>(null);
  const thinkBodyRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (planning) setLiveThinkOpen(true);
  }, [planning]);

  const visualTotal = assets.filter((a) => a.kind === 'video' || a.kind === 'image').length;
  const analyzedTotal = assets.filter((a) => (a.kind === 'video' || a.kind === 'image') && a.analysis).length;

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chatHistory, planning, pendingUserPrompt, streamingStatus]);

  useEffect(() => {
    const el = thinkBodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [streamingReasoning]);

  async function submit() {
    const trimmed = input.trim();
    if (!trimmed || planning) return;
    setInput('');
    await onSendPrompt(trimmed);
  }

  function handleFileSelect(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    void onUploadFiles(Array.from(fileList));
  }

  return (
    <aside className="chat-sidebar">
      {/* Compact Collapsible Asset Bar */}
      <div
        className={`compact-asset-bar ${dragOver ? 'drag-over' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (e.dataTransfer.files?.length) {
            void onUploadFiles(Array.from(e.dataTransfer.files));
          }
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="video/*,audio/*,image/*"
          style={{ display: 'none' }}
          onChange={(e) => {
            handleFileSelect(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={folderInputRef}
          type="file"
          multiple
          {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
          style={{ display: 'none' }}
          onChange={(e) => {
            handleFileSelect(e.target.files);
            e.target.value = '';
          }}
        />

        <div className="compact-asset-header">
          <button
            type="button"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              background: 'transparent',
              border: 'none',
              padding: 0,
              fontWeight: 600,
              fontSize: 12.5,
            }}
            onClick={() => setDrawerOpen((v) => !v)}
          >
            <FolderOpen size={15} color="#22d3ee" />
            <span>素材 ({assets.length})</span>
            {visualTotal > 0 && (
              <span className={`badge mono ${analyzedTotal === visualTotal ? 'badge-emerald' : 'badge-cyan'}`}>
                已阅片 {analyzedTotal}/{visualTotal}
              </span>
            )}
            {drawerOpen ? <ChevronUp size={14} color="#64748b" /> : <ChevronDown size={14} color="#64748b" />}
          </button>

          <div style={{ display: 'flex', gap: 5 }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={uploading || scanning}
              onClick={() => folderInputRef.current?.click()}
              title="上传整个素材文件夹（保留子目录结构）"
            >
              <FolderUp size={12} /> 传文件夹
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={uploading || scanning}
              onClick={() => fileInputRef.current?.click()}
              title="上传单个或多个视频/图片/音乐"
            >
              <Upload size={12} /> 传文件
            </button>
          </div>
        </div>

        {uploading && (
          <div style={{ padding: '0 14px 10px', display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#22d3ee' }}>
              <span>{uploadProgress < 100 ? '正在上传素材...' : '正在解析时长与缩略图...'}</span>
              <span className="mono">{uploadProgress}%</span>
            </div>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${uploadProgress}%` }} />
            </div>
          </div>
        )}

        {drawerOpen && (
          <div className="compact-asset-drawer scroller">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, paddingTop: 8 }}>
              <button
                type="button"
                className="btn btn-sm"
                style={{ flex: 1, borderColor: 'rgba(34,211,238,0.35)', color: '#22d3ee' }}
                disabled={analyzing || visualTotal === 0}
                onClick={() => void onAnalyzeAssets(analyzedTotal === visualTotal)}
              >
                {analyzing ? <Loader2 size={12} className="spin" /> : <Eye size={12} />}
                {analyzing
                  ? 'AI 正在逐个看图/抽帧阅片...'
                  : analyzedTotal === visualTotal && visualTotal > 0
                    ? '重新 AI 视觉阅片'
                    : '立即 AI 视觉阅片'}
              </button>

              {enableLocalScan && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setShowLocalInput((v) => !v)}
                  title="零拷贝扫描服务器本机路径"
                >
                  <HardDrive size={12} /> 本机路径
                </button>
              )}
            </div>

            {enableLocalScan && showLocalInput && (
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  className="input-dark mono"
                  value={localPathText}
                  onChange={(e) => setLocalPathText(e.target.value)}
                  placeholder="粘贴本机文件夹路径"
                />
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={scanning || !localPathText.trim()}
                  onClick={() =>
                    void onScanFolders(
                      localPathText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
                      false,
                    )
                  }
                >
                  扫描
                </button>
              </div>
            )}

            {assets.length === 0 ? (
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: '6px 2px' }}>
                可直接把视频或照片拖到这里，或点击上方「传文件夹」一次性导入。
              </div>
            ) : (
              assets.map((a) => (
                <div key={a.id} className="mini-asset-row" title={a.analysis?.summary || a.relativePath}>
                  <div className="mini-asset-thumb">
                    {a.thumbUrl ? (
                      <img src={withAuthQuery(a.thumbUrl)} alt={a.name} loading="lazy" />
                    ) : a.kind === 'audio' ? (
                      <Music size={14} color="#34d399" />
                    ) : a.kind === 'image' ? (
                      <ImageIcon size={14} color="#94a3b8" />
                    ) : (
                      <Film size={14} color="#64748b" />
                    )}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: 11.5,
                        color: 'var(--text-primary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {a.analysis?.summary || a.name}
                    </div>
                    <div style={{ fontSize: 10.5, color: 'var(--text-muted)', display: 'flex', gap: 6 }}>
                      <span>{a.folder}</span>
                      {a.duration > 0 && <span className="mono">{a.duration.toFixed(1)}s</span>}
                    </div>
                  </div>
                  {a.analysis && (
                    <span className={`badge mono ${a.analysis.usable ? 'badge-emerald' : 'badge-amber'}`}>
                      {a.analysis.usable ? `${a.analysis.qualityScore}分` : '低质'}
                    </span>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {/* Chat Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '10px 14px',
          borderBottom: '1px solid var(--border-subtle)',
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 13 }}>
          <Bot size={15} color="#22d3ee" /> AI 编导对话
        </span>
        <span className="badge badge-cyan mono" style={{ fontSize: 10.5 }}>
          {modelName}
        </span>
      </div>

      {/* Conversation History */}
      <div ref={listRef} className="chat-messages scroller">
        {chatHistory.length === 0 && !planning ? (
          <div className="empty-state" style={{ padding: '28px 16px' }}>
            <Bot size={28} strokeWidth={1.5} color="#22d3ee" />
            <div style={{ fontSize: 13, color: 'var(--text-primary)', fontWeight: 600 }}>
              所有剪辑、改旁白、换配音、调时长，直接对话说就行
            </div>
            <div style={{ fontSize: 12 }}>
              全链路直接调用本机 Qoder CLI（视觉阅片、深度思考、分镜编排、整片动画与配乐一气呵成）。每次都会先更新左侧可视化分镜脚本表，你确认后再生成视频。
            </div>
          </div>
        ) : (
          chatHistory.map((m) => (
            <div key={m.id} className={`chat-bubble ${m.role}`}>
              {m.role === 'user' && m.usedMotionSkill && (
                <div style={{ marginBottom: 5 }}>
                  <span className="badge badge-violet" style={{ fontSize: 10 }}>
                    <Sparkles size={10} /> 整片调用动画 SKILL
                  </span>
                </div>
              )}
              {m.role === 'assistant' && m.reasoning && (
                <details className="thinking-details">
                  <summary>
                    <ChevronDown size={13} className="thinking-chevron" />
                    <Brain size={12} color="#22d3ee" />
                    <span style={{ flex: 1 }}>深度思考过程（{m.reasoning.length} 字）</span>
                    <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>展开 / 收起</span>
                  </summary>
                  <div className="thinking-details-body scroller">{m.reasoning}</div>
                </details>
              )}
              <div>{m.content}</div>
              {m.summary && (
                <div style={{ marginTop: 6, fontSize: 11.5, color: '#34d399' }}>✓ 已更新左侧分镜表 · {m.summary}</div>
              )}
            </div>
          ))
        )}

        {planning && pendingUserPrompt && (
          <div className="chat-bubble user">
            {enableMotionSkill && (
              <div style={{ marginBottom: 5 }}>
                <span className="badge badge-violet" style={{ fontSize: 10 }}>
                  <Sparkles size={10} /> 整片调用动画 SKILL
                </span>
              </div>
            )}
            <div>{pendingUserPrompt}</div>
          </div>
        )}

        {planning && (
          <div className="thinking-live-box">
            <button
              type="button"
              className="thinking-live-header"
              onClick={() => setLiveThinkOpen((v) => !v)}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 12, fontWeight: 600, color: '#22d3ee', minWidth: 0 }}>
                <Loader2 size={14} className="spin" />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {streamingStatus || '正在深度思考分镜方案...'}
                </span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                <span className="badge mono" style={{ fontSize: 10 }}>
                  {streamingReasoning.length > 0 ? `思考 ${streamingReasoning.length} 字` : '流式连接中'}
                </span>
                {liveThinkOpen ? <ChevronUp size={14} color="#94a3b8" /> : <ChevronDown size={14} color="#94a3b8" />}
              </span>
            </button>

            {liveThinkOpen && streamingReasoning && (
              <div ref={thinkBodyRef} className="thinking-stream-body scroller">
                {streamingReasoning}
                <span className="thinking-caret" />
              </div>
            )}
          </div>
        )}
      </div>

      {/* Quick Prompts */}
      <div className="quick-prompts">
        {QUICK_PROMPTS.map((q) => (
          <button
            key={q}
            type="button"
            className="quick-chip"
            disabled={planning}
            onClick={() => setInput(q)}
          >
            {q.length > 20 ? q.slice(0, 20) + '…' : q}
          </button>
        ))}
      </div>

      {/* Composer + Hard Skill Toggles */}
      <div className="composer-box">
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 7 }}>
          <div
            role="switch"
            aria-checked={enableMotionSkill}
            tabIndex={0}
            className={`motion-toggle-card ${enableMotionSkill ? 'enabled' : ''}`}
            style={{ padding: '7px 9px' }}
            onClick={() => onToggleMotionSkill(!enableMotionSkill)}
            onKeyDown={(e) => {
              if (e.key === ' ' || e.key === 'Enter') {
                e.preventDefault();
                onToggleMotionSkill(!enableMotionSkill);
              }
            }}
            title="勾选后：确认脚本将整体调用 motion-showreel Skill 制作整片"
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
              <div className="motion-toggle-label" style={{ fontSize: 11.5 }}>
                <Sparkles size={13} color={enableMotionSkill ? '#c084fc' : '#64748b'} />
                <span>动画 SKILL</span>
              </div>
              <div style={{ fontSize: 10, color: enableMotionSkill ? '#d8b4fe' : 'var(--text-muted)' }}>
                {enableMotionSkill ? '整片动效开' : '已关闭'}
              </div>
            </div>
            <div className="toggle-switch" />
          </div>

          <div
            role="switch"
            aria-checked={enableSoundStudio}
            tabIndex={0}
            className={`motion-toggle-card ${enableSoundStudio ? 'enabled' : ''}`}
            style={{
              padding: '7px 9px',
              ...(enableSoundStudio
                ? {
                  borderColor: 'rgba(16, 185, 129, 0.6)',
                  background: 'var(--accent-emerald-soft)',
                  boxShadow: '0 0 18px rgba(16, 185, 129, 0.16)',
                }
                : {}),
            }}
            onClick={() => onToggleSoundStudio(!enableSoundStudio)}
            onKeyDown={(e) => {
              if (e.key === ' ' || e.key === 'Enter') {
                e.preventDefault();
                onToggleSoundStudio(!enableSoundStudio);
              }
            }}
            title="勾选后：生成音频时允许调用 sound-studio 制作专属配乐与转场音效"
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
              <div className="motion-toggle-label" style={{ fontSize: 11.5 }}>
                <Music size={13} color={enableSoundStudio ? '#34d399' : '#64748b'} />
                <span>音频 SKILL</span>
              </div>
              <div style={{ fontSize: 10, color: enableSoundStudio ? '#6ee7b7' : 'var(--text-muted)' }}>
                {enableSoundStudio ? 'sound-studio 开' : '已关闭'}
              </div>
            </div>
            <div
              className="toggle-switch"
              style={enableSoundStudio ? { background: '#10b981' } : undefined}
            />
          </div>
        </div>

        <textarea
          className="textarea-dark"
          rows={3}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void submit();
            }
          }}
          placeholder="输入需求、修改某段旁白或贴入参考脚本（Ctrl+Enter 发送）..."
        />

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {planning ? '可随时点击右侧按钮停止本次指令' : '先出脚本表 · 确认后再生成'}
          </span>
          {planning ? (
            <button
              type="button"
              className="btn btn-stop"
              onClick={onAbortPlanning}
            >
              <Square size={12} fill="currentColor" /> 停止生成
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={!input.trim()}
              onClick={() => void submit()}
            >
              <Send size={13} /> 发送
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}

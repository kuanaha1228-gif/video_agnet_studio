import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Clapperboard,
  Film,
  FolderPlus,
  KeyRound,
  MonitorPlay,
  Settings,
  Table2,
  Trash2,
} from 'lucide-react';
import type {
  CutItem,
  MotionJob,
  ProjectData,
  ProjectSummary,
  ServerCapabilities,
  StudioSettings,
  VoiceOption,
} from '../shared/types';
import { AuthRequiredError, api, setStoredToken } from './api';
import { AiDirectorPanel } from './components/AiDirectorPanel';
import { ExportModal } from './components/ExportModal';
import { PreviewPlayer } from './components/PreviewPlayer';
import { SettingsModal } from './components/SettingsModal';
import { StoryboardView } from './components/StoryboardView';

function getInitialProjectId(): string {
  const params = new URLSearchParams(window.location.search);
  return params.get('project') || '';
}

function syncProjectUrl(projectId: string) {
  const url = new URL(window.location.href);
  url.searchParams.set('project', projectId);
  window.history.replaceState(null, '', url.toString());
}

export function App() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [project, setProject] = useState<ProjectData | null>(null);
  const [settings, setSettings] = useState<StudioSettings | null>(null);
  const [capabilities, setCapabilities] = useState<ServerCapabilities>({
    enableLocalScan: true,
    lockSettings: false,
    requireAuth: false,
    maxUploadMb: 500,
    maxConcurrentExports: 2,
  });
  const [voices, setVoices] = useState<VoiceOption[]>([]);

  const [authNeeded, setAuthNeeded] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [authErr, setAuthErr] = useState<string | null>(null);

  const [centerTab, setCenterTab] = useState<'storyboard' | 'preview'>('storyboard');
  const [enableMotionSkill, setEnableMotionSkill] = useState(false);
  const [enableSoundStudio, setEnableSoundStudio] = useState(true);

  const [scanning, setScanning] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [analyzing, setAnalyzing] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [pendingUserPrompt, setPendingUserPrompt] = useState<string | null>(null);
  const [streamingStatus, setStreamingStatus] = useState('');
  const [streamingReasoning, setStreamingReasoning] = useState('');
  const planAbortRef = useRef<AbortController | null>(null);
  const [generating, setGenerating] = useState(false);
  const [wholeMotionJob, setWholeMotionJob] = useState<MotionJob | null>(null);

  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3600);
  }, []);

  const bootstrap = useCallback(
    async (preferredProjectId?: string) => {
      try {
        const [listRes, setRes] = await Promise.all([api.listProjects(), api.getSettings()]);
        setAuthNeeded(false);
        setProjects(listRes.projects);
        setSettings(setRes.settings);
        setCapabilities(setRes.capabilities);
        setVoices(setRes.voices);

        const targetId =
          preferredProjectId ||
          getInitialProjectId() ||
          listRes.projects[0]?.projectId ||
          'default';

        const projRes = await api.getProject(targetId);
        setProject(projRes.project);
        syncProjectUrl(projRes.project.projectId);

        const active =
          projRes.project.cuts.find((c) => c.cutId === projRes.project.activeCutId) ??
          projRes.project.cuts[0];
        if (active?.motionMode) {
          setEnableMotionSkill(true);
        }
        if (
          active?.status === 'preview_ready' ||
          active?.status === 'exported' ||
          active?.status === 'generating'
        ) {
          setCenterTab('preview');
        } else {
          setCenterTab('storyboard');
        }
      } catch (e) {
        if (e instanceof AuthRequiredError) {
          setAuthNeeded(true);
          return;
        }
        showToast(`连接后端失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [showToast],
  );

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  const activeCut: CutItem | null = useMemo(() => {
    if (!project) return null;
    return project.cuts.find((c) => c.cutId === project.activeCutId) ?? project.cuts[0] ?? null;
  }, [project]);

  const refreshProject = useCallback(async () => {
    if (!project) return;
    const res = await api.getProject(project.projectId);
    setProject(res.project);
  }, [project]);

  // Poll whole-video motion-showreel job for live logs & completion
  useEffect(() => {
    if (!activeCut || !project) return;
    const taskId = activeCut.wholeMotionTaskId;
    const active = activeCut.wholeMotionStatus === 'running' || activeCut.wholeMotionStatus === 'queued';
    if (!taskId || !active) return;

    let cancelled = false;
    const poll = async () => {
      try {
        const res = await api.getMotionJob(taskId);
        if (cancelled) return;
        setWholeMotionJob(res.job);
        if (res.job.status === 'done' || res.job.status === 'error') {
          await refreshProject();
          showToast(
            res.job.status === 'done'
              ? '整片成片制作完成，可直接播放审片！'
              : `整片制作失败：${res.job.error || ''}`,
          );
        }
      } catch {
        // ignore transient poll error
      }
    };

    void poll();
    const timer = window.setInterval(() => void poll(), 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeCut, project, refreshProject, showToast]);

  async function handleUnlock() {
    setAuthErr(null);
    try {
      await api.verifyToken(tokenInput.trim());
      setStoredToken(tokenInput.trim());
      await bootstrap();
    } catch (e) {
      setAuthErr(e instanceof Error ? e.message : '口令验证失败');
    }
  }

  async function handleSwitchProject(nextId: string) {
    setPlaying(false);
    setCurrentTime(0);
    await bootstrap(nextId);
  }

  async function handleNewProject() {
    const name = window.prompt('输入新工程名称（多人隔离互不干扰）：', `宣传片工程 #${projects.length + 1}`);
    if (name === null) return;
    try {
      setPlaying(false);
      setCurrentTime(0);
      const res = await api.createProject(name.trim() || undefined);
      setProjects(res.projects);
      setProject(res.project);
      syncProjectUrl(res.project.projectId);
      setCenterTab('storyboard');
      showToast(`已创建独立工程「${res.project.name}」`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleDeleteProject() {
    if (!project) return;
    const confirmed = window.confirm(
      `确定删除工程「${project.name}」及其上传的所有素材和分镜记录吗？此操作不可恢复。`,
    );
    if (!confirmed) return;
    try {
      setPlaying(false);
      setCurrentTime(0);
      const deletedName = project.name;
      const res = await api.deleteProject(project.projectId);
      setProjects(res.projects);
      const nextId = res.projects[0]?.projectId || 'default';
      await bootstrap(nextId);
      showToast(`已删除工程「${deletedName}」`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleUploadFiles(files: File[]) {
    if (!project) return;
    setUploading(true);
    setUploadProgress(0);
    try {
      const res = await api.uploadAssets(project.projectId, files, (pct) => setUploadProgress(pct));
      setProject(res.project);
      setProjects(res.projects);
      showToast(`已上传并索引 ${res.uploadedCount} 个素材`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
      setUploadProgress(0);
    }
  }

  async function handleScanFolders(folders: string[], replace: boolean) {
    if (!project) return;
    setScanning(true);
    try {
      const res = await api.scanFolders(project.projectId, folders, replace);
      setProject(res.project);
      setProjects(res.projects);
      showToast(`已扫描 ${res.project.assets.length} 个本地素材`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    } finally {
      setScanning(false);
    }
  }

  async function handleAnalyzeAssets(force = false) {
    if (!project) return;
    setAnalyzing(true);
    try {
      const res = await api.analyzeAssets(project.projectId, force);
      setProject(res.project);
      showToast(`AI 视觉阅片完成，已看懂 ${res.analyzedCount} 个素材内容`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    } finally {
      setAnalyzing(false);
    }
  }

  async function handleSendPrompt(prompt: string) {
    if (!project || !activeCut) return;
    planAbortRef.current?.abort();
    const ac = new AbortController();
    planAbortRef.current = ac;

    setPlanning(true);
    setPendingUserPrompt(prompt);
    setStreamingStatus('正在直连 Qoder CLI 启动深度思考...');
    setStreamingReasoning('');
    setPlaying(false);

    try {
      await api.planStoryboardStream(
        project.projectId,
        {
          prompt,
          enableMotionSkill,
          enableSoundStudio,
          cutId: activeCut.cutId,
        },
        {
          onStatus: (text) => setStreamingStatus(text),
          onReasoning: (delta) => setStreamingReasoning((prev) => prev + delta),
          onDone: (data) => {
            setProject(data.project);
            setCenterTab('storyboard');
            showToast('分镜脚本表已更新，确认无误后点击「确认脚本并生成」');
          },
        },
        ac.signal,
      );
    } catch (e) {
      if (ac.signal.aborted || (e instanceof Error && e.name === 'AbortError')) {
        showToast('已手动停止本次思考与脚本生成');
      } else {
        showToast(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (planAbortRef.current === ac) {
        planAbortRef.current = null;
      }
      setPlanning(false);
      setPendingUserPrompt(null);
      setStreamingStatus('');
      setStreamingReasoning('');
    }
  }

  function handleAbortPlanning() {
    planAbortRef.current?.abort();
  }

  async function handleCancelWholeMotion() {
    if (!project || !activeCut?.wholeMotionTaskId) return;
    try {
      const res = await api.cancelMotionJob(project.projectId, activeCut.wholeMotionTaskId);
      setProject(res.project);
      setWholeMotionJob(null);
      setCenterTab('storyboard');
      showToast('已停止整片 motion-showreel 渲染任务');
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleConfirmGenerate() {
    if (!project || !activeCut) return;
    setGenerating(true);
    setPlaying(false);
    try {
      const res = await api.generateCut(
        project.projectId,
        activeCut.cutId,
        enableMotionSkill,
        enableSoundStudio,
      );
      setProject(res.project);
      setCurrentTime(0);
      setCenterTab('preview');
      if (res.wholeMotionJobId) {
        showToast('已启动整片制作流水线（旁白 → 素材裁切 → 整体调用 motion-showreel）');
      } else {
        showToast('旁白与混音已生成，可以直接播放预览！');
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    } finally {
      setGenerating(false);
    }
  }

  if (authNeeded) {
    return (
      <div className="empty-state" style={{ height: '100vh' }}>
        <div
          style={{
            width: 360,
            padding: 24,
            borderRadius: 14,
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-strong)',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
            textAlign: 'left',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 15 }}>
            <KeyRound size={18} color="#22d3ee" /> Kuan Studio 访问口令
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            当前服务端已开启公网口令保护，请输入访问口令进入工作台。
          </div>
          <input
            className="input-dark mono"
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleUnlock();
            }}
            placeholder="输入访问口令"
            autoFocus
          />
          {authErr && <div style={{ fontSize: 12, color: '#fb7185' }}>{authErr}</div>}
          <button type="button" className="btn btn-primary" onClick={() => void handleUnlock()}>
            进入工作台
          </button>
        </div>
      </div>
    );
  }

  if (!project || !activeCut || !settings) {
    return (
      <div className="empty-state" style={{ height: '100vh' }}>
        <Clapperboard size={34} color="#22d3ee" />
        <div>正在连接视频工作台服务...</div>
      </div>
    );
  }

  const pendingAudioCount = activeCut.shots.filter(
    (s) => s.narration.trim() && !s.generatedAudioUrl,
  ).length;
  const isWholeMotionMode = Boolean(enableMotionSkill || activeCut.motionMode);
  const wholeMotionPending = isWholeMotionMode && activeCut.wholeMotionStatus !== 'done';
  const wholeMotionBusy =
    activeCut.wholeMotionStatus === 'running' || activeCut.wholeMotionStatus === 'queued';

  return (
    <div className="studio-shell">
      {/* Minimalist Top Bar */}
      <header className="studio-header">
        <div className="header-left">
          <div className="brand-mark">
            <div className="brand-dot">
              <Clapperboard size={14} />
            </div>
            <span>Kuan Studio</span>
          </div>

          <div className="divider-v" />

          <select
            className="cut-select"
            style={{ maxWidth: 180 }}
            value={project.projectId}
            onChange={(e) => void handleSwitchProject(e.target.value)}
            title="切换独立项目工程"
          >
            {projects.map((p) => (
              <option key={p.projectId} value={p.projectId}>
                {p.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="btn btn-sm btn-icon"
            title="新建独立工程"
            onClick={() => void handleNewProject()}
          >
            <FolderPlus size={14} />
          </button>

          <button
            type="button"
            className="btn btn-sm btn-icon"
            style={{ color: '#fb7185' }}
            title="删除当前工程"
            onClick={() => void handleDeleteProject()}
          >
            <Trash2 size={14} />
          </button>

          <select
            className="cut-select mono"
            value={`${project.targetSpec.width}x${project.targetSpec.height}`}
            onChange={async (e) => {
              const [w, h] = e.target.value.split('x').map(Number);
              const res = await api.updateSpec(project.projectId, { width: w, height: h });
              setProject(res.project);
            }}
          >
            <option value="1920x1080">16:9 · 1080P</option>
            <option value="1080x1920">9:16 · 竖屏</option>
            <option value="1280x720">16:9 · 720P</option>
          </select>
        </div>

        <div className="header-center">
          <div className="tab-group">
            <button
              type="button"
              className={`tab-btn ${centerTab === 'storyboard' ? 'active' : ''}`}
              onClick={() => {
                setPlaying(false);
                setCenterTab('storyboard');
              }}
            >
              <Table2 size={14} /> 分镜脚本表
              {activeCut.shots.length > 0 && (
                <span className="badge mono" style={{ fontSize: 10 }}>
                  {activeCut.shots.length}
                </span>
              )}
            </button>
            <button
              type="button"
              className={`tab-btn ${centerTab === 'preview' ? 'active' : ''}`}
              onClick={() => setCenterTab('preview')}
            >
              <MonitorPlay size={14} /> 视频预览
              {wholeMotionBusy && (
                <span className="badge badge-violet" style={{ fontSize: 10 }}>
                  生成中
                </span>
              )}
              {!wholeMotionBusy && (activeCut.wholeMotionVideoUrl || activeCut.mixedAudioUrl) && (
                <span className="badge badge-emerald" style={{ fontSize: 10 }}>
                  就绪
                </span>
              )}
            </button>
          </div>
        </div>

        <div className="header-right">
          <button
            type="button"
            className="btn btn-sm btn-icon"
            onClick={() => setSettingsOpen(true)}
            title="工作台与模型设置"
          >
            <Settings size={15} />
          </button>
          <button
            type="button"
            className="btn btn-emerald"
            disabled={activeCut.shots.length === 0 || wholeMotionBusy}
            onClick={() => {
              setPlaying(false);
              setExportOpen(true);
            }}
          >
            <Film size={14} /> 导出 MP4
          </button>
        </div>
      </header>

      {/* Clean 2-Column Workspace: Left Stage (Script Table / Preview) + Right Command Chat */}
      <main className="workspace-two-col">
        <section className="main-stage">
          {centerTab === 'storyboard' ? (
            <StoryboardView
              cut={activeCut}
              assets={project.assets}
              enableMotionSkill={enableMotionSkill}
              generating={generating}
              onConfirmGenerate={handleConfirmGenerate}
            />
          ) : (
            <PreviewPlayer
              projectId={project.projectId}
              assets={project.assets}
              cut={activeCut}
              wholeMotionJob={wholeMotionJob}
              targetSpec={project.targetSpec}
              currentTime={currentTime}
              playing={playing}
              onTimeChange={setCurrentTime}
              onTogglePlay={(next) => setPlaying((p) => (typeof next === 'boolean' ? next : !p))}
              onCancelWholeMotion={handleCancelWholeMotion}
            />
          )}
        </section>

        <AiDirectorPanel
          modelName={settings.model}
          assets={project.assets}
          assetRoots={project.assetRoots}
          enableLocalScan={capabilities.enableLocalScan}
          scanning={scanning}
          uploading={uploading}
          uploadProgress={uploadProgress}
          analyzing={analyzing}
          chatHistory={project.chatHistory}
          enableMotionSkill={enableMotionSkill}
          enableSoundStudio={enableSoundStudio}
          planning={planning}
          pendingUserPrompt={pendingUserPrompt}
          streamingStatus={streamingStatus}
          streamingReasoning={streamingReasoning}
          onUploadFiles={handleUploadFiles}
          onScanFolders={handleScanFolders}
          onAnalyzeAssets={handleAnalyzeAssets}
          onToggleMotionSkill={setEnableMotionSkill}
          onToggleSoundStudio={setEnableSoundStudio}
          onSendPrompt={handleSendPrompt}
          onAbortPlanning={handleAbortPlanning}
        />
      </main>

      <SettingsModal
        open={settingsOpen}
        locked={capabilities.lockSettings}
        settings={settings}
        voices={voices}
        onClose={() => setSettingsOpen(false)}
        onSaved={(next) => {
          setSettings(next);
          showToast('配置已保存');
        }}
      />

      <ExportModal
        open={exportOpen}
        projectId={project.projectId}
        cutId={activeCut.cutId}
        cutName={activeCut.name}
        targetSpec={project.targetSpec}
        pendingAudioCount={pendingAudioCount}
        wholeMotionPending={wholeMotionPending}
        wholeMotionVideoUrl={activeCut.wholeMotionVideoUrl}
        wholeMotionVideoPath={activeCut.wholeMotionVideoPath}
        onGenerateFirst={handleConfirmGenerate}
        onClose={() => setExportOpen(false)}
        onExportDone={() => {
          void refreshProject();
          showToast('成片 MP4 导出完成！');
        }}
      />

      {toast && <div className="toast-banner">{toast}</div>}
    </div>
  );
}

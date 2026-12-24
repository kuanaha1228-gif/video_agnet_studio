import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AssetItem, CutItem, MotionJob, ProjectData } from '../shared/types.js';
import { MOTION_DIR, ensureDataDirs, loadSettings } from './config.js';
import { getMediaBinDirs, resolveFfmpegBin, runBin } from './ffmpeg.js';
import { NARRATION_LEAD_IN_SEC, getCutTimelineLayout } from './mixer.js';
import { isBinAccessible, killProcessTree as killTreeShared } from './qoder.js';
import { getPythonBinDir, isSoundStudioAvailable } from './soundStudio.js';

const motionJobs = new Map<string, MotionJob>();
const activeChildren = new Map<string, ChildProcess>();
const cancelledJobs = new Set<string>();

interface QueuedWholeMotionTask {
  job: MotionJob;
  params: {
    project: ProjectData;
    cut: CutItem;
    preSynthFn?: (job: MotionJob) => Promise<{ project: ProjectData; cut: CutItem }>;
    onStart?: () => void;
    onComplete?: (videoPath: string, videoUrl: string) => void;
    onError?: (errMsg: string) => void;
  };
}

const motionQueue: QueuedWholeMotionTask[] = [];
let activeMotionCount = 0;
const MAX_CONCURRENT_MOTION = Math.max(1, Number(process.env.MAX_CONCURRENT_MOTION || 1));

function drainMotionQueue() {
  while (activeMotionCount < MAX_CONCURRENT_MOTION && motionQueue.length > 0) {
    const task = motionQueue.shift()!;
    activeMotionCount++;
    task.job.status = 'running';
    task.job.stage = '正在整理精选素材与旁白时间轴，准备整体调用 motion-showreel...';
    task.params.onStart?.();
    void executeWholeCutMotionJob(task.job, task.params).finally(() => {
      activeMotionCount--;
      drainMotionQueue();
    });
  }
}

export function getMotionJob(jobId: string): MotionJob | undefined {
  return motionJobs.get(jobId);
}

export function listMotionJobs(): MotionJob[] {
  return [...motionJobs.values()];
}

function killProcessTree(child: ChildProcess) {
  killTreeShared(child);
}

export function cancelMotionJob(jobId: string): MotionJob | undefined {
  const job = motionJobs.get(jobId);
  if (!job) return undefined;
  cancelledJobs.add(jobId);

  // Remove from waiting queue if still queued
  const qIdx = motionQueue.findIndex((t) => t.job.jobId === jobId);
  if (qIdx !== -1) {
    const [removed] = motionQueue.splice(qIdx, 1);
    removed.job.status = 'error';
    removed.job.stage = '已手动停止';
    removed.job.error = '用户已手动停止该任务';
    removed.job.logs.push('[已停止] 任务在排队阶段被用户取消');
    removed.params.onError?.('用户已手动停止该任务');
    return removed.job;
  }

  // Kill active child process tree if running
  const child = activeChildren.get(jobId);
  if (child) {
    killProcessTree(child);
    activeChildren.delete(jobId);
  }
  job.status = 'error';
  job.stage = '已手动停止';
  job.error = '用户已手动停止该任务';
  job.logs.push('[已停止] 正在终止 Qoder CLI 与渲染子进程...');
  return job;
}

function formatStreamJsonLine(rawLine: string): { stage?: string; log?: string } | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('{')) {
    return { log: trimmed.slice(0, 260) };
  }
  try {
    const evt = JSON.parse(trimmed) as Record<string, unknown>;
    const type = String(evt.type || '');
    if (type === 'system' && evt.subtype === 'init') {
      return {
        stage: `[3/3] Qoder CLI 已就绪（模型：${String(evt.model || 'default')}），正在读取 Skill 与分镜...`,
        log: `[Qoder 启动] model=${String(evt.model || 'default')} · permission=${String(evt.permissionMode || '')}`,
      };
    }
    if (type === 'assistant') {
      const msg = (evt.message ?? {}) as Record<string, unknown>;
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const block of content) {
        const b = (block ?? {}) as Record<string, unknown>;
        if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
          const snippet = b.thinking.trim().replace(/\s+/g, ' ').slice(0, 140);
          return { log: `[思考] ${snippet}${b.thinking.length > 140 ? '…' : ''}` };
        }
        if (b.type === 'tool_use') {
          const name = String(b.name || 'Tool');
          const input = (b.input ?? {}) as Record<string, unknown>;
          const hint =
            typeof input.command === 'string'
              ? input.command.slice(0, 110)
              : typeof input.file_path === 'string'
                ? path.basename(input.file_path)
                : typeof input.path === 'string'
                  ? path.basename(input.path)
                  : typeof input.skill === 'string'
                    ? input.skill
                    : '';
          const label = hint ? `${name}: ${hint}` : name;
          return {
            stage: `[3/3] Qoder 正在执行 ${label}`,
            log: `[工具] ${label}`,
          };
        }
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          const snippet = b.text.trim().replace(/\s+/g, ' ').slice(0, 180);
          return { log: `[Qoder] ${snippet}` };
        }
      }
      return null;
    }
    if (type === 'result') {
      const ms = Number(evt.duration_ms || 0);
      const sec = ms > 0 ? `${(ms / 1000).toFixed(1)}s` : '';
      return {
        stage: `[3/3] Qoder CLI 执行结束 (${sec})，正在校验产出 MP4...`,
        log: `[完成] subtype=${String(evt.subtype || '')} ${sec}`,
      };
    }
    return null;
  } catch {
    return { log: trimmed.slice(0, 260) };
  }
}
function findRenderedMp4(searchRoot: string): string | null {
  const candidates: string[] = [];

  function walk(dir: string, depth: number) {
    if (depth > 4 || !fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'staged-assets' || entry.name.startsWith('.')) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.mp4')) {
        candidates.push(full);
      }
    }
  }

  walk(searchRoot, 0);
  if (candidates.length === 0) return null;
  return (
    candidates.find((p) => path.basename(p).toLowerCase() === 'final.mp4') ??
    candidates.find((p) => p.includes(`${path.sep}out${path.sep}`)) ??
    candidates[0]
  );
}

export function startWholeCutMotionJob(params: {
  project: ProjectData;
  cut: CutItem;
  preSynthFn?: (job: MotionJob) => Promise<{ project: ProjectData; cut: CutItem }>;
  onStart?: () => void;
  onComplete?: (videoPath: string, videoUrl: string) => void;
  onError?: (errMsg: string) => void;
}): MotionJob {
  ensureDataDirs();
  const jobId = 'mot_' + crypto.randomBytes(5).toString('hex');
  const job: MotionJob = {
    jobId,
    cutId: params.cut.cutId,
    status: 'queued',
    stage: '任务已创建，排队准备执行...',
    logs: ['[任务创建] 准备执行整片制作流程（旁白合成 → 素材裁切 → 整体调用 motion-showreel）'],
  };
  motionJobs.set(jobId, job);

  motionQueue.push({
    job,
    params: {
      ...params,
      project: structuredClone(params.project),
      cut: structuredClone(params.cut),
    },
  });
  drainMotionQueue();
  return job;
}

async function stageSelectedAssets(
  runRoot: string,
  project: ProjectData,
  cut: CutItem,
  job: MotionJob,
): Promise<{
  stagedManifestPath: string;
  narrationWavPath: string | null;
  narrationJsonPath: string | null;
  totalDuration: number;
}> {
  const stagedDir = path.join(runRoot, 'staged-assets');
  fs.mkdirSync(stagedDir, { recursive: true });

  const ff = resolveFfmpegBin();
  const assetMap = new Map<string, AssetItem>(project.assets.map((a) => [a.id, a]));
  const layout = getCutTimelineLayout(cut);
  const totalDuration = layout.length > 0 ? layout[layout.length - 1].timelineEnd : 30;

  const stagedShots: Array<Record<string, unknown>> = [];
  const narrationSegments: Array<{ id: string; text: string; start: number; end: number }> = [];

  for (let i = 0; i < layout.length; i++) {
    const entry = layout[i];
    const shot = entry.shot;
    let stagedMediaRel: string | null = null;
    let mediaType: 'video' | 'image' | 'graphics_only' = 'graphics_only';

    if (shot.assetId) {
      const asset = assetMap.get(shot.assetId);
      if (asset && fs.existsSync(asset.fullPath)) {
        if (asset.kind === 'image') {
          const ext = path.extname(asset.fullPath) || '.jpg';
          const destName = `shot_${String(i + 1).padStart(2, '0')}${ext}`;
          fs.copyFileSync(asset.fullPath, path.join(stagedDir, destName));
          stagedMediaRel = `staged-assets/${destName}`;
          mediaType = 'image';
        } else if (asset.kind === 'video') {
          // Trim chosen range; if voice-driven duration exceeds remaining video length, smoothly freeze last frame with tpad
          const destName = `shot_${String(i + 1).padStart(2, '0')}.mp4`;
          const destPath = path.join(stagedDir, destName);
          const availDur = Math.max(0.5, (asset.duration || entry.duration) - shot.sourceIn);
          const padSec = Math.max(0, entry.duration - availDur);
          const vfArgs = padSec > 0.05
            ? ['-vf', `tpad=stop_mode=clone:stop_duration=${(padSec + 0.2).toFixed(3)}`]
            : [];
          job.logs.push(`[素材裁切] 镜头 #${i + 1} ${shot.title} (${shot.sourceIn}s~${(shot.sourceIn + entry.duration).toFixed(1)}s${padSec > 0.05 ? `, 末尾定格补齐 ${padSec.toFixed(1)}s` : ''})`);
          const trimRes = await runBin(ff, [
            '-y',
            '-ss',
            shot.sourceIn.toFixed(3),
            '-i',
            asset.fullPath,
            '-t',
            entry.duration.toFixed(3),
            '-an',
            ...vfArgs,
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '20',
            '-pix_fmt',
            'yuv420p',
            destPath,
          ]);
          if (trimRes.code === 0 && fs.existsSync(destPath)) {
            stagedMediaRel = `staged-assets/${destName}`;
            mediaType = 'video';
          }
        }
      }
    }

    if (shot.generatedChunks && shot.generatedChunks.length > 0) {
      for (const ch of shot.generatedChunks) {
        narrationSegments.push({
          id: ch.id,
          text: ch.text,
          start: Math.round((entry.timelineStart + NARRATION_LEAD_IN_SEC + ch.startOffset) * 1000) / 1000,
          end: Math.round((entry.timelineStart + NARRATION_LEAD_IN_SEC + ch.endOffset) * 1000) / 1000,
        });
      }
    } else if (shot.narration.trim()) {
      narrationSegments.push({
        id: shot.id,
        text: shot.narration.trim(),
        start: Math.round((entry.timelineStart + NARRATION_LEAD_IN_SEC) * 1000) / 1000,
        end: Math.max(entry.timelineStart + 0.5, entry.timelineEnd - 0.25),
      });
    }

    stagedShots.push({
      index: i + 1,
      id: shot.id,
      title: shot.title,
      timelineStart: entry.timelineStart,
      timelineEnd: entry.timelineEnd,
      duration: entry.duration,
      mediaType,
      stagedFile: stagedMediaRel,
      visualDescription: shot.selectionReason || (shot.assetId ? assetMap.get(shot.assetId)?.analysis?.summary : undefined),
      narration: shot.narration,
      subtitles: shot.subtitles,
      screenText: shot.screenText || '',
      motionDesignNote: shot.motionPrompt || '',
    });
  }

  // Also stage remaining high-quality usable photos so motion-showreel can do multi-photo montage/fast-cuts cleanly
  const extraPhotos: Array<{ id: string; folder: string; file: string; summary: string }> = [];
  const usedIds = new Set(layout.map((l) => l.shot.assetId).filter(Boolean));
  let extraIdx = 1;
  for (const a of project.assets) {
    if (a.kind !== 'image' || usedIds.has(a.id) || !fs.existsSync(a.fullPath)) continue;
    if (a.analysis && !a.analysis.usable) continue;
    const ext = path.extname(a.fullPath) || '.jpg';
    const destName = `extra_img_${String(extraIdx++).padStart(2, '0')}${ext}`;
    fs.copyFileSync(a.fullPath, path.join(stagedDir, destName));
    extraPhotos.push({
      id: a.id,
      folder: a.folder,
      file: `staged-assets/${destName}`,
      summary: a.analysis?.summary || a.name,
    });
  }

  let narrationWavPath: string | null = null;
  let narrationJsonPath: string | null = null;

  if (cut.mixedAudioFile && fs.existsSync(cut.mixedAudioFile)) {
    const destWav = path.join(stagedDir, 'narration_mix.wav');
    fs.copyFileSync(cut.mixedAudioFile, destWav);
    narrationWavPath = 'staged-assets/narration_mix.wav';

    const destJson = path.join(stagedDir, 'narration.json');
    fs.writeFileSync(
      destJson,
      JSON.stringify(
        {
          duration: totalDuration,
          file: narrationWavPath,
          segments: narrationSegments,
        },
        null,
        2,
      ),
      'utf8',
    );
    narrationJsonPath = 'staged-assets/narration.json';
  }

  const manifestPath = path.join(stagedDir, 'storyboard_manifest.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        projectName: project.name,
        targetSpec: project.targetSpec,
        totalDuration,
        audioPolicy: cut.audioPolicy,
        narrationWav: narrationWavPath,
        narrationTimeline: narrationJsonPath,
        shots: stagedShots,
        extraUsablePhotos: extraPhotos,
      },
      null,
      2,
    ),
    'utf8',
  );

  return {
    stagedManifestPath: manifestPath,
    narrationWavPath,
    narrationJsonPath,
    totalDuration,
  };
}

async function executeWholeCutMotionJob(
  job: MotionJob,
  params: {
    project: ProjectData;
    cut: CutItem;
    preSynthFn?: (job: MotionJob) => Promise<{ project: ProjectData; cut: CutItem }>;
    onComplete?: (videoPath: string, videoUrl: string) => void;
    onError?: (errMsg: string) => void;
  },
): Promise<void> {
  const settings = loadSettings();
  const slug = `showreel_${job.jobId}`;
  const runRoot = path.join(MOTION_DIR, job.jobId);
  fs.mkdirSync(runRoot, { recursive: true });

  try {
    if (!isBinAccessible(settings.qoderCliPath)) {
      throw new Error(`未找到 Qoder CLI：${settings.qoderCliPath}，请在设置中确认路径`);
    }

    let activeProject = params.project;
    let activeCut = params.cut;
    if (params.preSynthFn) {
      const prepared = await params.preSynthFn(job);
      activeProject = prepared.project;
      activeCut = prepared.cut;
    }

    if (cancelledJobs.has(job.jobId)) {
      throw new Error('用户已手动停止该任务');
    }

    job.stage = '[2/3] 正在裁切精选素材并打包整片分镜与旁白时间轴...';
    const staged = await stageSelectedAssets(runRoot, activeProject, activeCut, job);

    if (cancelledJobs.has(job.jobId)) {
      throw new Error('用户已手动停止该任务');
    }

    const skillMd = path.join(settings.motionSkillPath, 'SKILL.md');
    const soundSkillDir = settings.soundStudioSkillPath;
    const soundSkillMd = path.join(soundSkillDir, 'SKILL.md');
    const allowSoundStudio = Boolean(activeCut.audioPolicy.useSoundStudio) && isSoundStudioAvailable();
    const { width, height, fps } = activeProject.targetSpec;

    const soundDirective = allowSoundStudio
      ? `已授权同时调用 sound-studio 音频 Skill（文档路径：${soundSkillMd}，Python 命令 "${settings.pythonPath}"，Tier 1 就绪）！请借 sound-studio 按分镜情绪曲线与镜头落点制作专属氛围配乐、转场 whoosh/riser/impact、数据提示音，再与已合成好的真实旁白（${staged.narrationWavPath || '无'}）按人声优先做好闪避避让与 -14 LUFS 最终混音。音频设计意图：${activeCut.audioPolicy.soundDesignPrompt || '现代科技企业宣传片配乐与克制转场音效'}。`
      : staged.narrationWavPath
        ? `必须保留已合成好的真实旁白音轨（${staged.narrationWavPath}），可按需用内置合成器叠加轻柔低音量不抢人声的背景氛围配乐并做好人声避让与 -14 LUFS 混音，或直接使用该混音音频作为成片音轨。`
        : `使用内置合成器制作契合主题的背景配乐。`;

    const prompt = [
      `请先阅读技能文件 ${skillMd}，严格使用 motion-showreel 制作一整支完整的企业宣传片（注意：是制作整支完整成片，不是局部几秒片段！）。`,
      `工作目录已经为你准备好了完整分镜清单与精选素材：`,
      `- 整片分镜与素材清单：staged-assets/storyboard_manifest.json（务必完整读取！）`,
      staged.narrationWavPath
        ? `- 已合成好的整片旁白与原声混音音频：${staged.narrationWavPath}（对应句段时间轴见 ${staged.narrationJsonPath}）`
        : `- 本片无口播音频`,
      `- 精选好的真实照片与裁切好的视频片段都在 staged-assets/ 目录中，请把它们拷贝到你的项目 ${slug}/assets/ 并用 Canvas/HTML/CSS 动效有机融入到整体画面设计中（如高级画框、运镜推拉、数据大字、信息图层叠加、流畅转场与品牌落版，形成一整部风格统一的高质感宣传片）。`,
      `- 项目目录名：${slug}`,
      `- 明确规格：总时长约 ${staged.totalDuration.toFixed(1)} 秒，分辨率 ${width}x${height}，帧率 ${fps}fps。`,
      `- 声音要求：${soundDirective}`,
      `- 字幕与大字要求：每个镜头的 screenText 作为高质感动态排版大字呈现，同时可在底部呈现与 narration.json 精确同步的克制字幕；严守真实底线（不虚构实拍研发/产线场景，不把普通展会照错误标注成特定代数，未落地愿景标明“规划方向”并用概念图形动效表达）。`,
      `- 确认授权：用户已审批通过完整分镜，明确免除需求问答、风格帧确认与工作区预览停顿，请你直接完成 brief、代码编写、确定性检查，并直接构建导出最终完整成片到 ${slug}/out/final.mp4，跑完 inspect.mjs qa 技术检查。`,
    ].join('\n');

    const extraPaths = [...getMediaBinDirs(), ...getPythonBinDir()];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: [...extraPaths, process.env.PATH || ''].filter(Boolean).join(path.delimiter),
    };

    job.stage = `[3/3] Qoder CLI 正在整体运行 motion-showreel${allowSoundStudio ? ' + sound-studio' : ''} 制作整支 ${staged.totalDuration.toFixed(0)} 秒宣传片...`;
    job.logs.push(`[启动 Qoder CLI] 整体调用 motion-showreel${allowSoundStudio ? ' + sound-studio' : ''} (${activeCut.shots.length} 镜 · ${staged.totalDuration.toFixed(1)}s)`);

    const args = [
      '-p',
      '--permission-mode',
      'bypass_permissions',
      '--no-session-persistence',
      '--add-dir',
      settings.motionSkillPath,
      ...(allowSoundStudio ? ['--add-dir', soundSkillDir] : []),
      '-w',
      runRoot,
      '-o',
      'stream-json',
      '--',
      prompt,
    ];

    const startedAt = Date.now();
    const res = await new Promise<{ code: number }>((resolve, reject) => {
      const child = spawn(settings.qoderCliPath, args, {
        cwd: runRoot,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
      activeChildren.set(job.jobId, child);

      let stdoutBuf = '';
      let lastActivityAt = Date.now();

      const heartbeat = setInterval(() => {
        if (Date.now() - lastActivityAt >= 12000) {
          const elapsed = Math.round((Date.now() - startedAt) / 1000);
          job.logs.push(`[运行中] 已耗时 ${elapsed}s，Qoder CLI 仍在后台执行渲染/生成...`);
          if (job.logs.length > 120) job.logs.shift();
          lastActivityAt = Date.now();
        }
      }, 6000);

      child.stdout.on('data', (buf: Buffer) => {
        stdoutBuf += buf.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const rawLine of lines) {
          const parsed = formatStreamJsonLine(rawLine);
          if (!parsed) continue;
          lastActivityAt = Date.now();
          if (parsed.stage) job.stage = parsed.stage;
          if (parsed.log) {
            job.logs.push(parsed.log);
            if (job.logs.length > 120) job.logs.shift();
          }
        }
      });

      child.stderr.on('data', (buf: Buffer) => {
        for (const rawLine of buf.toString('utf8').split(/\r?\n/)) {
          const line = rawLine.trim();
          if (line) {
            lastActivityAt = Date.now();
            job.logs.push(`[err] ${line.slice(0, 260)}`);
            if (job.logs.length > 120) job.logs.shift();
          }
        }
      });

      child.on('error', (err) => {
        clearInterval(heartbeat);
        activeChildren.delete(job.jobId);
        reject(err);
      });

      child.on('close', (code) => {
        clearInterval(heartbeat);
        if (stdoutBuf.trim()) {
          const parsed = formatStreamJsonLine(stdoutBuf);
          if (parsed?.log) job.logs.push(parsed.log);
        }
        activeChildren.delete(job.jobId);
        resolve({ code: code ?? -1 });
      });
    });

    if (cancelledJobs.has(job.jobId)) {
      throw new Error('用户已手动停止该任务');
    }

    const rendered = findRenderedMp4(runRoot);
    if (!rendered) {
      const tail = job.logs.slice(-6).join(' | ');
      throw new Error(
        `Qoder CLI 退出码 ${res.code}，未在 ${runRoot} 下发现生成的整片 MP4。最近日志：${tail || '无输出'}`,
      );
    }

    const publicName = `${job.jobId}.mp4`;
    const finalCopy = path.join(MOTION_DIR, publicName);
    fs.copyFileSync(rendered, finalCopy);

    job.status = 'done';
    job.stage = '整片 motion-showreel 制作与渲染完成';
    job.videoPath = finalCopy;
    job.videoUrl = `/api/motion-files/${publicName}`;
    params.onComplete?.(finalCopy, job.videoUrl);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    job.status = 'error';
    job.stage = '整片动画制作失败';
    job.error = msg;
    job.logs.push(msg);
    params.onError?.(msg);
  }
}

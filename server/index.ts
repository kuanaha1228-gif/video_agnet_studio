import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import multer from 'multer';
import type { CutItem, ShotItem, StudioSettings } from '../shared/types.js';
import {
  EXPORT_DIR,
  MIX_DIR,
  MOTION_DIR,
  THUMBS_DIR,
  TTS_CACHE_DIR,
  VOICE_OPTIONS,
  createProject,
  deleteProject,
  ensureDataDirs,
  getAccessToken,
  getProjectUploadDir,
  getServerCapabilities,
  listProjects,
  loadProject,
  loadSettings,
  saveProject,
  saveSettings,
} from './config.js';
import { getExportJob, startExportJob } from './exporter.js';
import { resolveFfmpegBin, resolveFfprobeBin } from './ffmpeg.js';
import { generateOrRefineStoryboard, listAvailableModels } from './llm.js';
import { buildCutMixedAudio } from './mixer.js';
import { cancelMotionJob, getMotionJob, startWholeCutMotionJob } from './motion.js';
import { isBinAccessible } from './qoder.js';
import { scanAssetFolders } from './scanner.js';
import { generateSoundStudioBed, isSoundStudioAvailable } from './soundStudio.js';
import { synthesizeShotNarration } from './tts.js';
import { analyzeProjectAssets } from './vision.js';

ensureDataDirs();

const ALLOWED_UPLOAD_EXTS = new Set([
  '.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v',
  '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg',
  '.png', '.jpg', '.jpeg', '.webp',
]);

function sanitizeRelativeUploadPath(raw: string): string {
  const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[<>:"|?*\x00-\x1f]/g, '_'));
  return parts.length > 0 ? parts.join('/') : `file_${Date.now()}.mp4`;
}

// Decode multer latin1 filename back to utf8 when needed (Chinese filenames in multipart!)
function decodeUploadName(raw: string): string {
  if (!raw) return '';
  try {
    const decoded = Buffer.from(raw, 'latin1').toString('utf8');
    // If decoded contains replacement char, original was probably already utf8
    return decoded.includes('\uFFFD') ? raw : decoded;
  } catch {
    return raw;
  }
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

const caps = getServerCapabilities();

// Optional passcode auth middleware for public server deployment
app.use('/api', (req, res, next) => {
  const token = getAccessToken();
  if (!token || req.path === '/health' || req.path === '/auth/verify') {
    next();
    return;
  }
  const provided =
    (typeof req.headers['x-studio-token'] === 'string' ? req.headers['x-studio-token'] : '') ||
    (typeof req.query.token === 'string' ? req.query.token : '');
  if (provided !== token) {
    res.status(401).json({ error: '需要输入正确的访问口令', requireAuth: true });
    return;
  }
  next();
});

// Static media caches
app.use('/api/thumbs', express.static(THUMBS_DIR));
app.use('/api/tts-cache', express.static(TTS_CACHE_DIR));
app.use('/api/mix', express.static(MIX_DIR));
app.use('/api/exports', express.static(EXPORT_DIR));
app.use('/api/motion-files', express.static(MOTION_DIR));

// Health & capabilities
app.get('/api/health', (_req, res) => {
  const settings = loadSettings();
  const c = getServerCapabilities();
  res.json({
    ok: true,
    capabilities: c,
    ffmpeg: c.lockSettings ? 'configured' : resolveFfmpegBin(),
    ffprobe: c.lockSettings ? 'configured' : resolveFfprobeBin(),
    qoderCliExists: isBinAccessible(settings.qoderCliPath),
    motionSkillExists: fs.existsSync(path.join(settings.motionSkillPath, 'SKILL.md')),
    soundStudioSkillExists: isSoundStudioAvailable(),
    model: settings.model,
  });
});

app.post('/api/auth/verify', (req, res) => {
  const token = getAccessToken();
  if (!token) {
    res.json({ ok: true });
    return;
  }
  const provided = String((req.body as { token?: string })?.token || '');
  if (provided === token) {
    res.json({ ok: true });
  } else {
    res.status(401).json({ error: '访问口令不正确' });
  }
});

// Settings & voices & models
app.get('/api/settings', (_req, res) => {
  const settings = loadSettings();
  const c = getServerCapabilities();
  res.json({
    capabilities: c,
    settings: c.lockSettings
      ? {
        ...settings,
        qoderCliPath: '(已锁定)',
        motionSkillPath: '(已锁定)',
        soundStudioSkillPath: '(已锁定)',
        pythonPath: '(已锁定)',
        ffmpegPath: '',
        ffprobePath: '',
      }
      : settings,
    voices: VOICE_OPTIONS,
  });
});

app.post('/api/settings', (req, res) => {
  if (getServerCapabilities().lockSettings) {
    res.status(403).json({ error: '当前处于公网安全锁定模式（LOCK_SETTINGS=true），服务端配置禁止网页修改' });
    return;
  }
  const body = req.body as Partial<StudioSettings>;
  const updated = saveSettings(body);
  res.json({ settings: updated });
});

app.get('/api/models', async (_req, res) => {
  const models = await listAvailableModels();
  res.json({ models });
});

// Multi-Project Management
app.get('/api/projects', (_req, res) => {
  res.json({ projects: listProjects() });
});

app.post('/api/projects', (req, res) => {
  const { name } = req.body as { name?: string };
  const project = createProject(name);
  res.json({ project, projects: listProjects() });
});

app.delete('/api/projects/:projectId', (req, res) => {
  deleteProject(req.params.projectId);
  res.json({ projects: listProjects() });
});

app.get('/api/projects/:projectId', (req, res) => {
  res.json({ project: loadProject(req.params.projectId) });
});

app.post('/api/projects/:projectId/spec', (req, res) => {
  const { name, width, height, fps } = req.body as {
    name?: string;
    width?: number;
    height?: number;
    fps?: number;
  };
  const project = loadProject(req.params.projectId);
  if (name) project.name = name;
  if (width && height) {
    project.targetSpec.width = Number(width);
    project.targetSpec.height = Number(height);
  }
  if (fps) project.targetSpec.fps = Number(fps);
  saveProject(project);
  res.json({ project, projects: listProjects() });
});

// Browser streaming upload for files & whole folders (preserves subfolder hierarchy!)
const uploadMiddleware = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const tmpDir = path.join(getProjectUploadDir(String(req.params.projectId || 'default')), '.incoming');
      fs.mkdirSync(tmpDir, { recursive: true });
      cb(null, tmpDir);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(decodeUploadName(file.originalname)).toLowerCase();
      cb(null, `${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  }),
  limits: {
    fileSize: caps.maxUploadMb * 1024 * 1024,
    files: 200,
  },
});

app.post('/api/projects/:projectId/assets/upload', uploadMiddleware.array('files', 200), async (req, res) => {
  try {
    const projectId = String(req.params.projectId);
    const project = loadProject(projectId);
    const uploadRoot = getProjectUploadDir(projectId);
    const files = (req.files as Express.Multer.File[]) || [];

    if (files.length === 0) {
      res.status(400).json({ error: '未收到任何上传文件' });
      return;
    }

    let relPaths: string[] = [];
    const rawRel = (req.body as { relativePaths?: string | string[] })?.relativePaths;
    if (typeof rawRel === 'string') {
      try {
        const parsed = JSON.parse(rawRel);
        if (Array.isArray(parsed)) relPaths = parsed.map(String);
        else relPaths = [rawRel];
      } catch {
        relPaths = [rawRel];
      }
    } else if (Array.isArray(rawRel)) {
      relPaths = rawRel.map(String);
    }

    const warnings: string[] = [];
    let accepted = 0;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const decodedName = decodeUploadName(f.originalname);
      const ext = path.extname(decodedName).toLowerCase();

      if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
        try { fs.unlinkSync(f.path); } catch { /* ignore */ }
        warnings.push(`跳过不支持的文件类型：${decodedName}`);
        continue;
      }

      const relRaw = relPaths[i] || decodedName;
      const safeRel = sanitizeRelativeUploadPath(relRaw);
      const destPath = path.resolve(uploadRoot, safeRel);

      // Path traversal hard check
      if (!destPath.startsWith(path.resolve(uploadRoot) + path.sep)) {
        try { fs.unlinkSync(f.path); } catch { /* ignore */ }
        warnings.push(`拒绝非法路径：${relRaw}`);
        continue;
      }

      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.renameSync(f.path, destPath);
      accepted++;
    }

    const skipScan = String((req.body as { skipScan?: string })?.skipScan || '') === 'true';
    if (skipScan) {
      res.json({ project, uploadedCount: accepted, warnings, projects: listProjects() });
      return;
    }

    // Re-scan project uploadRoot + any existing local assetRoots
    const rootsToScan = Array.from(new Set([uploadRoot, ...project.assetRoots]));
    const { assets, validRoots, warnings: scanWarnings } = await scanAssetFolders(rootsToScan);

    // Re-point image thumbUrl and preserve existing visual analysis
    const prevAnalysisMap = new Map(project.assets.filter((a) => a.analysis).map((a) => [a.id, a.analysis]));
    for (const a of assets) {
      if (a.kind === 'image') {
        a.thumbUrl = `/api/projects/${project.projectId}/media/${a.id}`;
      }
      if (prevAnalysisMap.has(a.id)) {
        a.analysis = prevAnalysisMap.get(a.id);
      }
    }

    project.assetRoots = validRoots;
    project.assets = assets;
    saveProject(project);

    res.json({
      project,
      uploadedCount: accepted,
      warnings: [...warnings, ...scanWarnings],
      projects: listProjects(),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Chunked upload for large videos (>70MB) to safely bypass Cloudflare's 100MB single-request limit
app.post('/api/projects/:projectId/assets/upload-chunk', uploadMiddleware.single('chunk'), async (req, res) => {
  try {
    const projectId = String(req.params.projectId);
    const project = loadProject(projectId);
    const uploadRoot = getProjectUploadDir(projectId);
    const file = req.file;
    const body = req.body as {
      uploadId?: string;
      chunkIndex?: string;
      totalChunks?: string;
      relativePath?: string;
      skipScan?: string;
    };

    if (!file) {
      res.status(400).json({ error: '缺少上传分片数据' });
      return;
    }

    const uploadId = String(body.uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const chunkIndex = Number(body.chunkIndex);
    const totalChunks = Number(body.totalChunks);
    const relRaw = decodeUploadName(String(body.relativePath || file.originalname));

    if (!uploadId || !Number.isInteger(chunkIndex) || !Number.isInteger(totalChunks) || totalChunks < 1) {
      try { fs.unlinkSync(file.path); } catch { /* ignore */ }
      res.status(400).json({ error: '无效的分片参数' });
      return;
    }

    const safeRel = sanitizeRelativeUploadPath(relRaw);
    const ext = path.extname(safeRel).toLowerCase();
    if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
      try { fs.unlinkSync(file.path); } catch { /* ignore */ }
      res.status(400).json({ error: `不支持的文件类型：${relRaw}` });
      return;
    }

    const chunkDir = path.join(uploadRoot, '.chunks', uploadId);
    fs.mkdirSync(chunkDir, { recursive: true });
    const chunkDest = path.join(chunkDir, `part_${String(chunkIndex).padStart(5, '0')}`);
    fs.renameSync(file.path, chunkDest);

    if (chunkIndex < totalChunks - 1) {
      res.json({ ok: true, completed: false, chunkIndex });
      return;
    }

    // Assemble final file on the last chunk
    const destPath = path.resolve(uploadRoot, safeRel);
    if (!destPath.startsWith(path.resolve(uploadRoot) + path.sep)) {
      fs.rmSync(chunkDir, { recursive: true, force: true });
      res.status(400).json({ error: `拒绝非法路径：${relRaw}` });
      return;
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const ws = fs.createWriteStream(destPath);
    for (let i = 0; i < totalChunks; i++) {
      const partPath = path.join(chunkDir, `part_${String(i).padStart(5, '0')}`);
      if (!fs.existsSync(partPath)) {
        ws.close();
        throw new Error(`分片缺失：#${i}`);
      }
      await new Promise<void>((resolve, reject) => {
        const rs = fs.createReadStream(partPath);
        rs.on('error', reject);
        rs.on('end', () => resolve());
        rs.pipe(ws, { end: false });
      });
    }
    await new Promise<void>((resolve, reject) => {
      ws.on('finish', resolve);
      ws.on('error', reject);
      ws.end();
    });
    try { fs.rmSync(chunkDir, { recursive: true, force: true }); } catch { /* ignore */ }

    if (String(body.skipScan || '') === 'true') {
      res.json({ ok: true, completed: true, project, uploadedCount: 1, warnings: [], projects: listProjects() });
      return;
    }

    const rootsToScan = Array.from(new Set([uploadRoot, ...project.assetRoots]));
    const { assets, validRoots, warnings: scanWarnings } = await scanAssetFolders(rootsToScan);
    const prevAnalysisMap = new Map(project.assets.filter((a) => a.analysis).map((a) => [a.id, a.analysis]));
    for (const a of assets) {
      if (a.kind === 'image') a.thumbUrl = `/api/projects/${project.projectId}/media/${a.id}`;
      if (prevAnalysisMap.has(a.id)) a.analysis = prevAnalysisMap.get(a.id);
    }

    project.assetRoots = validRoots;
    project.assets = assets;
    saveProject(project);

    res.json({
      ok: true,
      completed: true,
      project,
      uploadedCount: 1,
      warnings: scanWarnings,
      projects: listProjects(),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Zero-copy local folder scan (can be disabled via ENABLE_LOCAL_SCAN=false on public servers)
app.post('/api/projects/:projectId/assets/scan', async (req, res) => {
  if (!getServerCapabilities().enableLocalScan) {
    res.status(403).json({ error: '公网模式已禁用服务器本地路径扫描，请直接拖拽或上传素材文件夹' });
    return;
  }
  try {
    const { folders, replace } = req.body as { folders: string[]; replace?: boolean };
    if (!Array.isArray(folders)) {
      res.status(400).json({ error: '请提供有效的本地文件夹路径列表' });
      return;
    }
    const project = loadProject(req.params.projectId);
    const uploadRoot = getProjectUploadDir(project.projectId);
    const mergedRoots = replace
      ? [uploadRoot, ...folders]
      : [uploadRoot, ...project.assetRoots, ...folders];
    const { assets, validRoots, warnings } = await scanAssetFolders(mergedRoots);

    const prevAnalysisMap = new Map(project.assets.filter((a) => a.analysis).map((a) => [a.id, a.analysis]));
    for (const a of assets) {
      if (a.kind === 'image') {
        a.thumbUrl = `/api/projects/${project.projectId}/media/${a.id}`;
      }
      if (prevAnalysisMap.has(a.id)) {
        a.analysis = prevAnalysisMap.get(a.id);
      }
    }

    project.assetRoots = validRoots;
    project.assets = assets;
    saveProject(project);
    res.json({ project, warnings, projects: listProjects() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Stream project-scoped media with HTTP Range support
app.get('/api/projects/:projectId/media/:assetId', (req, res) => {
  const project = loadProject(req.params.projectId);
  const asset = project.assets.find((a) => a.id === req.params.assetId);
  if (!asset || !fs.existsSync(asset.fullPath)) {
    res.status(404).json({ error: '素材文件不存在' });
    return;
  }

  const stat = fs.statSync(asset.fullPath);
  const fileSize = stat.size;
  const ext = path.extname(asset.fullPath).toLowerCase();
  const mimeMap: Record<string, string> = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
  };
  const contentType = mimeMap[ext] || 'application/octet-stream';
  const range = req.headers.range;

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
    });
    fs.createReadStream(asset.fullPath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(asset.fullPath).pipe(res);
  }
});

// Manual / automatic AI visual content indexing across all video & image assets
app.post('/api/projects/:projectId/assets/analyze', async (req, res) => {
  try {
    const { force } = (req.body || {}) as { force?: boolean };
    const project = loadProject(req.params.projectId);
    const result = await analyzeProjectAssets(project.assets, { force: Boolean(force), concurrency: 3 });
    project.assets = result.assets;
    saveProject(project);
    res.json({
      project,
      analyzedCount: result.analyzedCount,
      failedCount: result.failedCount,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Stage 1 (Streaming SSE): Real-time AI visual indexing + streaming reasoning + abort support
app.post('/api/projects/:projectId/storyboard/plan-stream', async (req, res) => {
  const { prompt, enableMotionSkill, enableSoundStudio, cutId } = req.body as {
    prompt: string;
    enableMotionSkill?: boolean;
    enableSoundStudio?: boolean;
    cutId?: string;
  };
  if (!prompt?.trim()) {
    res.status(400).json({ error: '请输入剪辑或旁白需求' });
    return;
  }

  const projectId = req.params.projectId;
  const project = loadProject(projectId);
  const targetCutId = cutId || project.activeCutId;
  const cut = project.cuts.find((c) => c.cutId === targetCutId) ?? project.cuts[0];

  const hasVisual = project.assets.some((a) => a.kind === 'video' || a.kind === 'image');
  if (!hasVisual && !enableMotionSkill) {
    res.status(400).json({ error: '请先上传或导入至少一个视频或图片素材文件夹' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: unknown) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      ac.abort();
    }
  });

  try {
    const unanalyzed = project.assets.filter((a) => (a.kind === 'video' || a.kind === 'image') && !a.analysis);
    if (unanalyzed.length > 0) {
      sendEvent('status', { text: `正在 AI 视觉阅片（分析 ${unanalyzed.length} 个未阅素材的画面内容）...` });
      const visRes = await analyzeProjectAssets(project.assets, { force: false, concurrency: 3 });
      project.assets = visRes.assets;
      saveProject(project);
    }

    if (ac.signal.aborted) return;

    const useMotion = Boolean(enableMotionSkill);
    const allowSound = enableSoundStudio !== false;
    sendEvent('status', { text: '正在结合画面内容深度思考选片与脚本结构...' });

    let jsonChars = 0;
    const plan = await generateOrRefineStoryboard({
      prompt: prompt.trim(),
      assets: project.assets,
      currentCut: cut,
      enableMotionSkill: useMotion,
      enableSoundStudio: allowSound,
      chatHistory: project.chatHistory.map((m) => ({ role: m.role, content: m.content })),
      signal: ac.signal,
      onReasoningDelta: (delta) => {
        sendEvent('reasoning', { delta });
      },
      onContentDelta: (delta) => {
        jsonChars += delta.length;
        if (jsonChars <= delta.length) {
          sendEvent('status', { text: '思考完成，正在输出结构化分镜脚本表...' });
        }
      },
    });

    if (ac.signal.aborted) return;

    cut.motionMode = useMotion;
    cut.audioPolicy = plan.audioPolicy;
    cut.shots = plan.shots;
    cut.status = 'storyboard_pending';
    cut.mixedAudioUrl = null;
    cut.mixedAudioFile = null;
    cut.wholeMotionStatus = useMotion ? 'idle' : undefined;
    cut.wholeMotionTaskId = null;
    cut.wholeMotionVideoUrl = null;
    cut.wholeMotionVideoPath = null;
    cut.wholeMotionError = null;
    cut.updatedAt = new Date().toISOString();

    const now = new Date().toISOString();
    project.chatHistory.push(
      {
        id: 'msg_' + crypto.randomBytes(4).toString('hex'),
        role: 'user',
        content: prompt.trim(),
        timestamp: now,
        usedMotionSkill: useMotion,
      },
      {
        id: 'msg_' + crypto.randomBytes(4).toString('hex'),
        role: 'assistant',
        content: plan.reply,
        reasoning: plan.reasoning,
        timestamp: new Date().toISOString(),
        usedMotionSkill: useMotion,
        summary: `共 ${plan.shots.length} 个镜头`,
      },
    );

    saveProject(project);
    sendEvent('done', { project, reply: plan.reply, reasoning: plan.reasoning });
  } catch (err) {
    if (!ac.signal.aborted) {
      sendEvent('error', { error: err instanceof Error ? err.message : String(err) });
    }
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

// Stage 1: AI Director Storyboard (non-streaming fallback)
app.post('/api/projects/:projectId/storyboard/plan', async (req, res) => {
  try {
    const { prompt, enableMotionSkill, enableSoundStudio, cutId } = req.body as {
      prompt: string;
      enableMotionSkill?: boolean;
      enableSoundStudio?: boolean;
      cutId?: string;
    };
    if (!prompt?.trim()) {
      res.status(400).json({ error: '请输入剪辑或旁白需求' });
      return;
    }

    const project = loadProject(req.params.projectId);
    const targetCutId = cutId || project.activeCutId;
    const cut = project.cuts.find((c) => c.cutId === targetCutId) ?? project.cuts[0];

    const hasVisual = project.assets.some((a) => a.kind === 'video' || a.kind === 'image');
    if (!hasVisual && !enableMotionSkill) {
      res.status(400).json({ error: '请先上传或导入至少一个视频或图片素材文件夹' });
      return;
    }

    // Ensure the model actually SEES every unanalyzed video/image before selecting shots!
    const unanalyzed = project.assets.filter((a) => (a.kind === 'video' || a.kind === 'image') && !a.analysis);
    if (unanalyzed.length > 0) {
      const visRes = await analyzeProjectAssets(project.assets, { force: false, concurrency: 3 });
      project.assets = visRes.assets;
      saveProject(project);
    }

    const useMotion = Boolean(enableMotionSkill);
    const plan = await generateOrRefineStoryboard({
      prompt: prompt.trim(),
      assets: project.assets,
      currentCut: cut,
      enableMotionSkill: useMotion,
      enableSoundStudio: enableSoundStudio !== false,
      chatHistory: project.chatHistory.map((m) => ({ role: m.role, content: m.content })),
    });

    cut.motionMode = useMotion;
    cut.audioPolicy = plan.audioPolicy;
    cut.shots = plan.shots;
    cut.status = 'storyboard_pending';
    cut.mixedAudioUrl = null;
    cut.mixedAudioFile = null;
    cut.wholeMotionStatus = useMotion ? 'idle' : undefined;
    cut.wholeMotionTaskId = null;
    cut.wholeMotionVideoUrl = null;
    cut.wholeMotionVideoPath = null;
    cut.wholeMotionError = null;
    cut.updatedAt = new Date().toISOString();

    const now = new Date().toISOString();
    project.chatHistory.push(
      {
        id: 'msg_' + crypto.randomBytes(4).toString('hex'),
        role: 'user',
        content: prompt.trim(),
        timestamp: now,
        usedMotionSkill: useMotion,
      },
      {
        id: 'msg_' + crypto.randomBytes(4).toString('hex'),
        role: 'assistant',
        content: plan.reply,
        timestamp: new Date().toISOString(),
        usedMotionSkill: useMotion,
        summary: `共 ${plan.shots.length} 个镜头`,
      },
    );

    saveProject(project);
    res.json({ project, reply: plan.reply });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Update cut
app.put('/api/projects/:projectId/cut/:cutId', (req, res) => {
  const project = loadProject(req.params.projectId);
  const cut = project.cuts.find((c) => c.cutId === req.params.cutId);
  if (!cut) {
    res.status(404).json({ error: '分镜方案不存在' });
    return;
  }
  const body = req.body as Partial<CutItem>;
  if (body.name) cut.name = body.name;
  if (typeof body.motionMode === 'boolean') cut.motionMode = body.motionMode;
  if (body.shots) cut.shots = body.shots;
  if (body.audioPolicy) cut.audioPolicy = body.audioPolicy;
  if (body.status) cut.status = body.status;
  cut.updatedAt = new Date().toISOString();
  saveProject(project);
  res.json({ project });
});

// Add Cut variant
app.post('/api/projects/:projectId/cut', (req, res) => {
  const { name, cloneFromCutId } = req.body as { name?: string; cloneFromCutId?: string };
  const project = loadProject(req.params.projectId);
  const source = cloneFromCutId ? project.cuts.find((c) => c.cutId === cloneFromCutId) : null;
  const newCutId = 'cut_' + crypto.randomBytes(4).toString('hex');
  const newCut: CutItem = source
    ? {
      ...structuredClone(source),
      cutId: newCutId,
      name: name || `成片版本 #${project.cuts.length + 1}`,
      status: source.shots.length > 0 ? 'storyboard_pending' : 'empty',
      exportedVideoUrl: null,
      exportedVideoPath: null,
      updatedAt: new Date().toISOString(),
    }
    : {
      cutId: newCutId,
      name: name || `成片版本 #${project.cuts.length + 1}`,
      status: 'empty',
      audioPolicy: {
        originalAudioMode: 'mute',
        originalAudioGain: 0.15,
        bgmAssetId: null,
        bgmPath: null,
        bgmGain: 0.22,
        duckingEnabled: true,
        targetLufs: -14,
      },
      shots: [],
      updatedAt: new Date().toISOString(),
    };
  project.cuts.push(newCut);
  project.activeCutId = newCutId;
  saveProject(project);
  res.json({ project, cut: newCut });
});

// Helper: synthesize all shot narrations + optional sound-studio BGM/SFX bed + final mix
async function synthesizeAllShotsAndMix(
  projectId: string,
  cutId: string,
  opts?: {
    useSoundStudioBed?: boolean;
    onProgress?: (msg: string) => void;
  },
) {
  const project = loadProject(projectId);
  const cut = project.cuts.find((c) => c.cutId === cutId);
  if (!cut) throw new Error('分镜方案不存在');

  const shots = cut.shots;
  const results: ShotItem[] = [];
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    opts?.onProgress?.(`[1/3] 合成旁白 (${i + 1}/${shots.length})：${s.title}`);
    results.push(await synthesizeShotNarration(s));
  }

  const latest = loadProject(projectId);
  const latestCut = latest.cuts.find((c) => c.cutId === cutId)!;
  latestCut.shots = results;

  // In standard mode (or when explicitly requested), use sound-studio to generate bespoke BGM + transition SFX bed
  if (
    opts?.useSoundStudioBed &&
    !latestCut.audioPolicy.bgmPath &&
    isSoundStudioAvailable()
  ) {
    try {
      const ss = await generateSoundStudioBed({
        cut: latestCut,
        onLog: (m) => opts?.onProgress?.(m),
      });
      latestCut.audioPolicy.soundStudioFile = ss.wavPath;
      latestCut.audioPolicy.bgmPath = ss.wavPath;
    } catch (err) {
      opts?.onProgress?.(
        `[sound-studio 提示] 音频 Skill 生成未完成，回退为纯旁白混音：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  opts?.onProgress?.('[1/3] 旁白与音轨准备完毕，正在混音并统一响度 (-14 LUFS)...');
  const mixed = await buildCutMixedAudio(latestCut, latest.assets);
  latestCut.mixedAudioFile = mixed.mixedFile;
  latestCut.mixedAudioUrl = mixed.mixedUrl;
  latestCut.updatedAt = new Date().toISOString();
  saveProject(latest);
  return { project: latest, cut: latestCut };
}

// Stage 2: Confirm Storyboard ->
// - If motionMode: return IMMEDIATELY with jobId so UI switches to live progress + logs (TTS -> Stage -> Qoder CLI motion-showreel [+ sound-studio])!
// - If regular mode: run TTS + optional sound-studio BGM/SFX + mix and return preview_ready.
app.post('/api/projects/:projectId/cut/:cutId/generate', async (req, res) => {
  try {
    const { enableMotionSkill, enableSoundStudio } = req.body as {
      enableMotionSkill?: boolean;
      enableSoundStudio?: boolean;
    };
    const projectId = req.params.projectId;
    const project = loadProject(projectId);
    const cut = project.cuts.find((c) => c.cutId === req.params.cutId);
    if (!cut || cut.shots.length === 0) {
      res.status(400).json({ error: '分镜为空，请先生成或添加镜头' });
      return;
    }

    const shouldRunWholeMotion = Boolean(enableMotionSkill || cut.motionMode);
    const allowSoundStudio =
      typeof enableSoundStudio === 'boolean'
        ? enableSoundStudio
        : Boolean(cut.audioPolicy.useSoundStudio);

    cut.audioPolicy.useSoundStudio = allowSoundStudio;
    saveProject(project);

    if (shouldRunWholeMotion) {
      cut.motionMode = true;
      const job = startWholeCutMotionJob({
        project,
        cut,
        preSynthFn: async (activeJob) => {
          // In whole-video motion-showreel mode, motion-showreel itself receives sound-studio skill directly
          // so it composes BGM/SFX synchronized to exact animation beats alongside narration_mix.wav!
          return synthesizeAllShotsAndMix(projectId, cut.cutId, {
            useSoundStudioBed: false,
            onProgress: (msg) => {
              activeJob.stage = msg;
              activeJob.logs.push(msg);
            },
          });
        },
        onStart: () => {
          const latest = loadProject(projectId);
          const targetCut = latest.cuts.find((c) => c.cutId === cut.cutId);
          if (targetCut) {
            targetCut.wholeMotionStatus = 'running';
            saveProject(latest);
          }
        },
        onComplete: (videoPath, videoUrl) => {
          const latest = loadProject(projectId);
          const targetCut = latest.cuts.find((c) => c.cutId === cut.cutId);
          if (targetCut) {
            targetCut.wholeMotionVideoPath = videoPath;
            targetCut.wholeMotionVideoUrl = videoUrl;
            targetCut.wholeMotionStatus = 'done';
            targetCut.wholeMotionError = null;
            targetCut.exportedVideoPath = videoPath;
            targetCut.exportedVideoUrl = videoUrl;
            targetCut.status = 'preview_ready';
            saveProject(latest);
          }
        },
        onError: (errMsg) => {
          const latest = loadProject(projectId);
          const targetCut = latest.cuts.find((c) => c.cutId === cut.cutId);
          if (targetCut) {
            targetCut.wholeMotionStatus = 'error';
            targetCut.wholeMotionError = errMsg;
            saveProject(latest);
          }
        },
      });
      cut.wholeMotionTaskId = job.jobId;
      cut.wholeMotionStatus = job.status === 'running' ? 'running' : 'queued';
      cut.wholeMotionError = null;
      cut.status = 'generating';
      cut.updatedAt = new Date().toISOString();
      saveProject(project);
      res.json({ project, wholeMotionJobId: job.jobId });
      return;
    }

    // Standard non-skill video mode: TTS + optional sound-studio BGM/SFX + mix
    const done = await synthesizeAllShotsAndMix(projectId, cut.cutId, {
      useSoundStudioBed: allowSoundStudio,
    });
    done.cut.status = 'preview_ready';
    saveProject(done.project);
    res.json({ project: done.project, wholeMotionJobId: null });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Single-shot TTS re-synthesis
app.post('/api/projects/:projectId/cut/:cutId/shot/:shotId/resynth', async (req, res) => {
  try {
    const project = loadProject(req.params.projectId);
    const cut = project.cuts.find((c) => c.cutId === req.params.cutId);
    const idx = cut?.shots.findIndex((s) => s.id === req.params.shotId) ?? -1;
    if (!cut || idx === -1) {
      res.status(404).json({ error: '镜头不存在' });
      return;
    }
    const patch = req.body as Partial<ShotItem>;
    const merged: ShotItem = { ...cut.shots[idx], ...patch };
    cut.shots[idx] = await synthesizeShotNarration(merged);

    const mixed = await buildCutMixedAudio(cut, project.assets);
    cut.mixedAudioFile = mixed.mixedFile;
    cut.mixedAudioUrl = mixed.mixedUrl;
    cut.status = 'preview_ready';
    cut.updatedAt = new Date().toISOString();

    saveProject(project);
    res.json({ project });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Motion job poll & cancel
app.get('/api/motion/:jobId', (req, res) => {
  const job = getMotionJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: '动画任务不存在' });
    return;
  }
  res.json({ job });
});

app.post('/api/projects/:projectId/motion/:jobId/cancel', (req, res) => {
  const job = cancelMotionJob(req.params.jobId);
  const project = loadProject(req.params.projectId);
  for (const c of project.cuts) {
    if (c.wholeMotionTaskId === req.params.jobId) {
      c.wholeMotionStatus = 'idle';
      c.wholeMotionError = '已手动停止';
      c.status = 'storyboard_pending';
    }
  }
  saveProject(project);
  res.json({ ok: true, job, project });
});

// Stage 3: Final Export (with queue limiter)
app.post('/api/projects/:projectId/cut/:cutId/export', (req, res) => {
  const { burnSubtitles = true } = req.body as { burnSubtitles?: boolean };
  const project = loadProject(req.params.projectId);
  const cut = project.cuts.find((c) => c.cutId === req.params.cutId);
  if (!cut || cut.shots.length === 0) {
    res.status(400).json({ error: '分镜为空，无法导出' });
    return;
  }
  const job = startExportJob({ project, cut, burnSubtitles: Boolean(burnSubtitles) });
  res.json({ job });
});

app.get('/api/export/:jobId', (req, res) => {
  const job = getExportJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: '导出任务不存在' });
    return;
  }
  if (job.status === 'done' && job.outputUrl && job.outputPath) {
    const project = loadProject(job.projectId);
    const cut = project.cuts.find((c) => c.cutId === job.cutId);
    if (cut && cut.exportedVideoUrl !== job.outputUrl) {
      cut.exportedVideoUrl = job.outputUrl;
      cut.exportedVideoPath = job.outputPath;
      cut.status = 'exported';
      saveProject(project);
    }
  }
  res.json({ job });
});

// Serve built frontend in production
const distDir = path.resolve(process.cwd(), 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 4310);
app.listen(PORT, HOST, () => {
  console.log(`[Kuan Video Studio] 服务已启动 (localScan=${caps.enableLocalScan}, lockSettings=${caps.lockSettings}, auth=${caps.requireAuth})`);
  if (HOST === '0.0.0.0' || HOST === '::') {
    console.log(`  ➜ 本机访问: http://127.0.0.1:${PORT}`);
    const nets = os.networkInterfaces();
    for (const iface of Object.values(nets)) {
      for (const addr of iface || []) {
        if (addr.family === 'IPv4' && !addr.internal) {
          console.log(`  ➜ 局域网访问: http://${addr.address}:${PORT}`);
        }
      }
    }
  } else {
    console.log(`  ➜ 访问地址: http://${HOST}:${PORT}`);
  }
});

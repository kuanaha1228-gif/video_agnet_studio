import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ProjectData,
  ProjectSummary,
  ServerCapabilities,
  StudioSettings,
  VoiceOption,
} from '../shared/types.js';

export const DATA_DIR = path.resolve(process.cwd(), 'data');
export const PROJECTS_DIR = path.join(DATA_DIR, 'projects');
export const THUMBS_DIR = path.join(DATA_DIR, 'thumbs');
export const TTS_CACHE_DIR = path.join(DATA_DIR, 'tts-cache');
export const MIX_DIR = path.join(DATA_DIR, 'mix');
export const EXPORT_DIR = path.join(DATA_DIR, 'exports');
export const MOTION_DIR = path.join(DATA_DIR, 'motion');

export function ensureDataDirs(): void {
  for (const dir of [DATA_DIR, PROJECTS_DIR, THUMBS_DIR, TTS_CACHE_DIR, MIX_DIR, EXPORT_DIR, MOTION_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function getServerCapabilities(): ServerCapabilities {
  return {
    enableLocalScan: process.env.ENABLE_LOCAL_SCAN !== 'false',
    lockSettings: process.env.LOCK_SETTINGS === 'true',
    requireAuth: Boolean(process.env.STUDIO_ACCESS_TOKEN?.trim()),
    maxUploadMb: Math.max(50, Number(process.env.MAX_UPLOAD_MB || 500)),
    maxConcurrentExports: Math.max(1, Number(process.env.MAX_CONCURRENT_EXPORTS || 2)),
  };
}

export function getAccessToken(): string {
  return process.env.STUDIO_ACCESS_TOKEN?.trim() || '';
}

export const VOICE_OPTIONS: VoiceOption[] = [
  { id: 'zh-CN-YunyangNeural', label: '云扬 · 新闻播音男声（宣传片首选）', gender: 'male', style: '沉稳权威' },
  { id: 'zh-CN-YunjianNeural', label: '云健 · 纪录片磁性男声', gender: 'male', style: '激昂有力' },
  { id: 'zh-CN-YunxiNeural', label: '云希 · 阳光叙事男声', gender: 'male', style: '自然流畅' },
  { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 温暖知性女声', gender: 'female', style: '亲和大气' },
  { id: 'zh-CN-XiaoyiNeural', label: '晓伊 · 清澈品牌女声', gender: 'female', style: '灵动现代' },
  { id: 'zh-CN-YunxiaNeural', label: '云夏 · 活力解说声线', gender: 'male', style: '轻快明亮' },
];

function detectPythonPath(): string {
  if (process.platform !== 'win32') {
    for (const candidate of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return 'python3';
  }
  const home = os.homedir();
  const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const pythonDir = path.join(localApp, 'Programs', 'Python');
  if (fs.existsSync(pythonDir)) {
    const dirs = fs.readdirSync(pythonDir).filter((d) => d.startsWith('Python')).sort().reverse();
    for (const d of dirs) {
      const exe = path.join(pythonDir, d, 'python.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return 'python';
}

function detectQoderCliPath(): string {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const winDefault = path.join(home, '.qoder', 'bin', 'qodercli', 'qodercli.exe');
    return fs.existsSync(winDefault) ? winDefault : 'qodercli';
  }
  const unixCandidates = [
    path.join(home, '.qoder', 'bin', 'qodercli', 'qodercli'),
    '/opt/homebrew/bin/qodercli',
    '/usr/local/bin/qodercli',
    path.join(home, '.local', 'bin', 'qodercli'),
  ];
  for (const c of unixCandidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'qodercli';
}

export function getDefaultSettings(): StudioSettings {
  const home = os.homedir();
  return {
    model: process.env.QODER_MODEL?.trim() || 'DeepSeek-Flash',
    defaultVoice: process.env.DEFAULT_TTS_VOICE?.trim() || 'zh-CN-YunyangNeural',
    defaultRate: '+0%',
    qoderCliPath: process.env.QODER_CLI_PATH?.trim() || detectQoderCliPath(),
    motionSkillPath:
      process.env.MOTION_SKILL_PATH?.trim() || path.join(home, '.agents', 'skills', 'motion-showreel'),
    soundStudioSkillPath:
      process.env.SOUND_STUDIO_SKILL_PATH?.trim() || path.join(home, '.gemini', 'config', 'skills', 'sound-studio'),
    pythonPath: process.env.PYTHON_PATH?.trim() || detectPythonPath(),
    ffmpegPath: process.env.FFMPEG_PATH?.trim() || '',
    ffprobePath: process.env.FFPROBE_PATH?.trim() || '',
  };
}

const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

export function loadSettings(): StudioSettings {
  ensureDataDirs();
  const defaults = getDefaultSettings();
  if (!fs.existsSync(SETTINGS_FILE)) return defaults;
  try {
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    // Environment variables override saved config when LOCK_SETTINGS is active
    if (getServerCapabilities().lockSettings) {
      return { ...saved, ...defaults };
    }
    return { ...defaults, ...saved };
  } catch {
    return defaults;
  }
}

export function saveSettings(partial: Partial<StudioSettings>): StudioSettings {
  ensureDataDirs();
  const merged = { ...loadSettings(), ...partial };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

export function sanitizeProjectId(raw: string): string {
  const cleaned = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  return cleaned || 'default';
}

export function getProjectDir(projectId: string): string {
  return path.join(PROJECTS_DIR, sanitizeProjectId(projectId));
}

export function getProjectUploadDir(projectId: string): string {
  const dir = path.join(getProjectDir(projectId), 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getProjectFilePath(projectId: string): string {
  return path.join(getProjectDir(projectId), 'project.json');
}

export function createEmptyProject(projectId = 'default', name = '未命名宣传片工程'): ProjectData {
  const now = new Date().toISOString();
  return {
    projectId: sanitizeProjectId(projectId),
    name,
    targetSpec: {
      width: 1920,
      height: 1080,
      fps: 30,
    },
    assetRoots: [],
    assets: [],
    cuts: [
      {
        cutId: 'main',
        name: '主成片 #1',
        status: 'empty',
        audioPolicy: {
          originalAudioMode: 'mute',
          originalAudioGain: 0.15,
          bgmAssetId: null,
          bgmPath: null,
          bgmGain: 0.22,
          duckingEnabled: true,
          targetLufs: -14,
          useSoundStudio: true,
          soundDesignPrompt: '',
          notes: '默认静音原声，人声优先并自动压低背景音乐',
        },
        shots: [],
        updatedAt: now,
      },
    ],
    activeCutId: 'main',
    chatHistory: [],
    updatedAt: now,
  };
}

export function listProjects(): ProjectSummary[] {
  ensureDataDirs();
  const entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
  const list: ProjectSummary[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pFile = path.join(PROJECTS_DIR, entry.name, 'project.json');
    if (!fs.existsSync(pFile)) continue;
    try {
      const proj = JSON.parse(fs.readFileSync(pFile, 'utf8')) as ProjectData;
      list.push({
        projectId: proj.projectId || entry.name,
        name: proj.name || entry.name,
        assetCount: proj.assets?.length ?? 0,
        cutCount: proj.cuts?.length ?? 1,
        updatedAt: proj.updatedAt || new Date(0).toISOString(),
      });
    } catch {
      // skip corrupted entry
    }
  }

  if (list.length === 0) {
    const def = createEmptyProject('default', '默认宣传片工程');
    saveProject(def);
    list.push({
      projectId: def.projectId,
      name: def.name,
      assetCount: 0,
      cutCount: 1,
      updatedAt: def.updatedAt,
    });
  }

  list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return list;
}

export function createProject(name?: string): ProjectData {
  ensureDataDirs();
  const id = 'proj_' + crypto.randomBytes(4).toString('hex');
  const proj = createEmptyProject(id, name?.trim() || `宣传片工程 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`);
  return saveProject(proj);
}

export function loadProject(projectId = 'default'): ProjectData {
  ensureDataDirs();
  const safeId = sanitizeProjectId(projectId);
  const pFile = getProjectFilePath(safeId);
  if (!fs.existsSync(pFile)) {
    const proj = createEmptyProject(safeId, safeId === 'default' ? '默认宣传片工程' : `工程 ${safeId}`);
    return saveProject(proj);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(pFile, 'utf8')) as ProjectData;
    parsed.projectId = safeId;
    if (!parsed.cuts || parsed.cuts.length === 0) {
      return saveProject(createEmptyProject(safeId, parsed.name || '默认宣传片工程'));
    }
    return parsed;
  } catch {
    return saveProject(createEmptyProject(safeId));
  }
}

export function saveProject(project: ProjectData): ProjectData {
  ensureDataDirs();
  const safeId = sanitizeProjectId(project.projectId);
  const dir = getProjectDir(safeId);
  fs.mkdirSync(dir, { recursive: true });
  project.projectId = safeId;
  project.updatedAt = new Date().toISOString();
  fs.writeFileSync(getProjectFilePath(safeId), JSON.stringify(project, null, 2), 'utf8');
  return project;
}

export function deleteProject(projectId: string): void {
  const safeId = sanitizeProjectId(projectId);
  const dir = getProjectDir(safeId);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

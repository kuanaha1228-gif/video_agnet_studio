export type MediaKind = 'video' | 'audio' | 'image';

export interface VisualSegment {
  start: number;
  end: number;
  content: string;
  usable: boolean;
  score: number; // 1..10
  bestFor?: string;
}

export interface AssetVisualAnalysis {
  analyzedAt: string;
  model: string;
  summary: string;
  usable: boolean;
  qualityScore: number; // 1..10
  hasBurnedSubtitles?: boolean;
  rejectReason?: string;
  tags: string[];
  bestFor?: string;
  segments?: VisualSegment[];
  contactSheetUrl?: string;
}

export interface AssetItem {
  id: string;
  name: string;
  folder: string;
  relativePath: string;
  fullPath: string;
  kind: MediaKind;
  duration: number; // seconds, 0 for image
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  sizeBytes: number;
  thumbUrl?: string;
  analysis?: AssetVisualAnalysis;
}

export type OriginalAudioMode = 'mute' | 'keep' | 'duck';

export interface AudioPolicy {
  originalAudioMode: OriginalAudioMode;
  originalAudioGain: number; // 0..1.5
  bgmAssetId: string | null;
  bgmPath: string | null;
  bgmGain: number; // 0..1.0
  duckingEnabled: boolean;
  targetLufs: number; // e.g. -14
  useSoundStudio?: boolean;
  soundDesignPrompt?: string;
  soundStudioFile?: string | null;
  notes?: string;
}

export interface SubtitleChunk {
  id: string;
  text: string;
  startOffset: number; // relative to shot start (seconds)
  endOffset: number;   // relative to shot start (seconds)
  audioUrl?: string;
  audioFile?: string;
  duration: number;
}

export type ShotKind = 'video_clip' | 'motion_showreel';

export interface ShotItem {
  id: string;
  title: string;
  kind: ShotKind;
  assetId: string | null; // null if motion_showreel before rendered
  sourceIn: number;
  sourceOut: number;
  narration: string;
  subtitles: string[];
  screenText?: string;
  voice: string;
  rate: string; // e.g. "+0%", "+10%", "-5%"
  audioNote?: string;
  selectionReason?: string;
  motionPrompt?: string | null;
  motionDuration?: number;
  motionTaskId?: string | null;
  motionVideoPath?: string | null;
  motionVideoUrl?: string | null;
  motionStatus?: 'idle' | 'queued' | 'running' | 'done' | 'error';
  motionError?: string | null;
  // Populated after TTS synthesis
  generatedChunks?: SubtitleChunk[];
  generatedAudioUrl?: string | null;
  generatedAudioFile?: string | null;
  generatedAudioDuration?: number;
  durationMismatch?: boolean;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  timestamp: string;
  usedMotionSkill?: boolean;
  summary?: string;
}

export interface CutItem {
  cutId: string;
  name: string;
  status: 'empty' | 'storyboard_pending' | 'generating' | 'preview_ready' | 'exported';
  motionMode?: boolean;
  audioPolicy: AudioPolicy;
  shots: ShotItem[];
  mixedAudioUrl?: string | null;
  mixedAudioFile?: string | null;
  wholeMotionTaskId?: string | null;
  wholeMotionStatus?: 'idle' | 'queued' | 'running' | 'done' | 'error';
  wholeMotionVideoUrl?: string | null;
  wholeMotionVideoPath?: string | null;
  wholeMotionError?: string | null;
  exportedVideoUrl?: string | null;
  exportedVideoPath?: string | null;
  updatedAt: string;
}

export interface ProjectData {
  projectId: string;
  name: string;
  targetSpec: {
    width: number;
    height: number;
    fps: number;
  };
  assetRoots: string[];
  assets: AssetItem[];
  cuts: CutItem[];
  activeCutId: string;
  chatHistory: ChatMessage[];
  updatedAt: string;
}

export interface StudioSettings {
  model: string;
  defaultVoice: string;
  defaultRate: string;
  qoderCliPath: string;
  motionSkillPath: string;
  soundStudioSkillPath: string;
  pythonPath: string;
  ffmpegPath: string;
  ffprobePath: string;
}

export interface ExportJob {
  jobId: string;
  projectId: string;
  cutId: string;
  status: 'queued' | 'running' | 'done' | 'error';
  progress: number; // 0..100
  stage: string;
  outputPath?: string;
  outputUrl?: string;
  error?: string;
  logs: string[];
}

export interface MotionJob {
  jobId: string;
  cutId: string;
  status: 'queued' | 'running' | 'done' | 'error';
  stage: string;
  videoPath?: string;
  videoUrl?: string;
  error?: string;
  logs: string[];
}

export interface VoiceOption {
  id: string;
  label: string;
  gender: 'male' | 'female';
  style: string;
}

export interface ProjectSummary {
  projectId: string;
  name: string;
  assetCount: number;
  cutCount: number;
  updatedAt: string;
}

export interface ServerCapabilities {
  enableLocalScan: boolean;
  lockSettings: boolean;
  requireAuth: boolean;
  maxUploadMb: number;
  maxConcurrentExports: number;
}

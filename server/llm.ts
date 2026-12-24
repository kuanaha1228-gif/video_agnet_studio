import type { AssetItem, AudioPolicy, CutItem, ShotItem } from '../shared/types.js';
import { loadSettings } from './config.js';
import { listQoderModels, normalizeQoderModel, runQoderCli } from './qoder.js';
import { splitNarrationToSubtitles } from './tts.js';

export async function listAvailableModels(): Promise<string[]> {
  return listQoderModels();
}

export interface DirectorPlanResult {
  reply: string;
  reasoning?: string;
  audioPolicy: AudioPolicy;
  shots: ShotItem[];
}

function extractJsonBlock(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error('Qoder 模型未返回有效的 JSON 分镜结构，请重试或补充指令。');
  }
  return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
}

function clampNum(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeDirectorResult(
  parsed: Record<string, unknown>,
  assets: AssetItem[],
  currentCut: CutItem,
  enableMotionSkill: boolean,
  enableSoundStudio: boolean,
  defaultVoice: string,
  defaultRate: string,
): DirectorPlanResult {
  const assetMap = new Map(assets.map((a) => [a.id, a]));
  const visualAssets = assets.filter((a) => a.kind === 'video' || a.kind === 'image');
  const audioAssets = assets.filter((a) => a.kind === 'audio');

  const rawPolicy = (parsed.audioPolicy ?? {}) as Record<string, unknown>;
  const mode = rawPolicy.originalAudioMode;
  const originalAudioMode = mode === 'keep' || mode === 'duck' || mode === 'mute'
    ? mode
    : currentCut.audioPolicy.originalAudioMode;

  let bgmAssetId = typeof rawPolicy.bgmAssetId === 'string' && assetMap.has(rawPolicy.bgmAssetId)
    ? rawPolicy.bgmAssetId
    : currentCut.audioPolicy.bgmAssetId;
  let bgmPath = bgmAssetId ? (assetMap.get(bgmAssetId)?.fullPath ?? null) : currentCut.audioPolicy.bgmPath;

  if (rawPolicy.bgmAssetId === null) {
    bgmAssetId = null;
    bgmPath = null;
  } else if (!bgmAssetId && typeof rawPolicy.bgmAssetId === 'string') {
    const matched = audioAssets.find((a) => a.name.includes(String(rawPolicy.bgmAssetId)));
    if (matched) {
      bgmAssetId = matched.id;
      bgmPath = matched.fullPath;
    }
  }

  const audioPolicy: AudioPolicy = {
    originalAudioMode,
    originalAudioGain: clampNum(rawPolicy.originalAudioGain, 0, 1.5, currentCut.audioPolicy.originalAudioGain),
    bgmAssetId,
    bgmPath,
    bgmGain: clampNum(rawPolicy.bgmGain, 0, 1.0, currentCut.audioPolicy.bgmGain),
    duckingEnabled: typeof rawPolicy.duckingEnabled === 'boolean'
      ? rawPolicy.duckingEnabled
      : currentCut.audioPolicy.duckingEnabled,
    targetLufs: clampNum(rawPolicy.targetLufs, -24, -8, currentCut.audioPolicy.targetLufs),
    useSoundStudio: enableSoundStudio
      ? (typeof rawPolicy.useSoundStudio === 'boolean' ? rawPolicy.useSoundStudio : !bgmPath)
      : false,
    soundDesignPrompt: enableSoundStudio && typeof rawPolicy.soundDesignPrompt === 'string'
      ? rawPolicy.soundDesignPrompt.trim()
      : currentCut.audioPolicy.soundDesignPrompt,
    notes: typeof rawPolicy.notes === 'string' ? rawPolicy.notes : currentCut.audioPolicy.notes,
  };

  const rawShots = Array.isArray(parsed.shots) ? parsed.shots : [];
  const existingMap = new Map(currentCut.shots.map((s) => [s.id, s]));

  const shots: ShotItem[] = rawShots.map((item, idx) => {
    const s = (item ?? {}) as Record<string, unknown>;
    const id = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `shot_${idx + 1}`;
    const prev = existingMap.get(id);
    const kind: ShotItem['kind'] = 'video_clip';

    let assetId: string | null = typeof s.assetId === 'string' && assetMap.has(s.assetId) ? s.assetId : null;
    if (!assetId && !enableMotionSkill) {
      const fallbackByName = typeof s.assetId === 'string'
        ? visualAssets.find((v) => v.name.includes(String(s.assetId)) || v.relativePath.includes(String(s.assetId)))
        : undefined;
      assetId = fallbackByName?.id ?? prev?.assetId ?? visualAssets[idx % Math.max(1, visualAssets.length)]?.id ?? null;
    }

    const asset = assetId ? assetMap.get(assetId) : undefined;
    const isImageAsset = asset?.kind === 'image';
    const maxDur = !asset || isImageAsset ? 15 : (asset.duration > 0 ? asset.duration : 10);

    let sourceIn = !asset || isImageAsset ? 0 : clampNum(s.sourceIn, 0, Math.max(0, maxDur - 0.5), 0);
    let sourceOut = clampNum(s.sourceOut, sourceIn + 0.5, maxDur, Math.min(maxDur, sourceIn + 5));
    if (sourceOut <= sourceIn + 0.2) {
      sourceIn = 0;
      sourceOut = Math.min(maxDur, 5);
    }

    const narration = typeof s.narration === 'string' ? s.narration.trim() : '';
    const explicitSubs = Array.isArray(s.subtitles)
      ? s.subtitles.map((x) => String(x).trim()).filter(Boolean)
      : undefined;
    const subtitles = splitNarrationToSubtitles(narration, explicitSubs);

    const motionPrompt = enableMotionSkill && typeof s.motionPrompt === 'string' && s.motionPrompt.trim()
      ? s.motionPrompt.trim()
      : null;

    return {
      id,
      title: typeof s.title === 'string' && s.title.trim() ? s.title.trim() : `镜头 ${idx + 1}`,
      kind,
      assetId,
      sourceIn: Math.round(sourceIn * 100) / 100,
      sourceOut: Math.round(sourceOut * 100) / 100,
      narration,
      subtitles,
      screenText: typeof s.screenText === 'string' && s.screenText.trim() ? s.screenText.trim() : undefined,
      voice: typeof s.voice === 'string' && s.voice.trim() ? s.voice.trim() : (prev?.voice || defaultVoice),
      rate: typeof s.rate === 'string' && /^[+-]\d+%$/.test(s.rate.trim()) ? s.rate.trim() : (prev?.rate || defaultRate),
      audioNote: typeof s.audioNote === 'string' ? s.audioNote : undefined,
      selectionReason: typeof s.selectionReason === 'string' ? s.selectionReason.trim() : undefined,
      motionPrompt,
    };
  });

  return {
    reply: typeof parsed.reply === 'string' && parsed.reply.trim()
      ? parsed.reply.trim()
      : `已为你规划 ${shots.length} 个镜头分镜，请先在分镜表中确认，满意后点击「确认脚本并生成」。`,
    audioPolicy,
    shots,
  };
}

export async function generateOrRefineStoryboard(params: {
  prompt: string;
  assets: AssetItem[];
  currentCut: CutItem;
  enableMotionSkill: boolean;
  enableSoundStudio?: boolean;
  chatHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
  signal?: AbortSignal;
  onReasoningDelta?: (delta: string) => void;
  onContentDelta?: (delta: string) => void;
}): Promise<DirectorPlanResult> {
  const settings = loadSettings();
  const allowSoundStudio = params.enableSoundStudio !== false;

  const assetLines = params.assets.map((a) => ({
    id: a.id,
    kind: a.kind,
    folder: a.folder,
    name: a.name,
    duration: a.duration,
    resolution: a.width > 0 ? `${a.width}x${a.height}` : undefined,
    hasAudio: a.hasAudio,
    visualSummary: a.analysis?.summary,
    usable: a.analysis?.usable,
    qualityScore: a.analysis?.qualityScore,
    hasBurnedSubtitles: a.analysis?.hasBurnedSubtitles,
    rejectReason: a.analysis?.rejectReason,
    tags: a.analysis?.tags,
    bestFor: a.analysis?.bestFor,
    segments: a.analysis?.segments,
  }));

  const currentStoryboard = params.currentCut.shots.map((s) => ({
    id: s.id,
    title: s.title,
    kind: s.kind,
    assetId: s.assetId,
    sourceIn: s.sourceIn,
    sourceOut: s.sourceOut,
    narration: s.narration,
    subtitles: s.subtitles,
    screenText: s.screenText,
    voice: s.voice,
    rate: s.rate,
    motionPrompt: s.motionPrompt,
  }));

  const motionRule = params.enableMotionSkill
    ? `【整片动效 Skill 模式已开启（重要！）】用户已勾选「动画 SKILL」。用户确认分镜后，后端会把**整支宣传片**连同精选素材和旁白打包，一次性**整体调用 motion-showreel Skill 制作整部完整宣传片**（不是只在中间插几秒碎片动画！）。因此：
   - 每一镜都统一设 kind 为 "video_clip"，优先挑选高质量真实照片/视频素材填入 assetId 与精确 sourceIn/sourceOut（仅纯数据动效/概念产线/品牌落版可设 assetId 为 null）；
   - 必须为每一镜填写 screenText（提炼后的屏幕大字/视觉标题，如「约 2 分钟 → 约 1 分钟」「规划方向｜AI 柔性液体组装线」，不要照抄整句旁白）以及 motionPrompt（描述整片统一视觉风格下，照片推拉、快切节奏、数据动效、图文排版、概念动画与转场方式）；
   - 严格守住企业宣传片真实底线：绝不虚构研发场景、不把普通展会照张冠李戴成某一代样机、不用快进视频伪造制作速度、未落地的前瞻业务明确标为“规划方向”并以概念图形动画呈现。`
    : `【动画 Skill 已关闭（硬性禁止）】用户未勾选「动画 SKILL」。走常规素材剪辑模式，所有镜头必须全部从已有视频/图片素材中选择 assetId，motionPrompt 必须为 null。`;

  const recentHistoryText = params.chatHistory
    .slice(-6)
    .map((m) => `[${m.role === 'user' ? '用户' : '编导'}]: ${m.content}`)
    .join('\n');

  const fullPrompt = `你是顶级企业宣传片编导与分镜剪辑师。你的任务是根据用户的多文件夹素材清单（含真实视觉阅片内容）和文字需求，输出清晰、节奏紧凑、旁白有感染力的结构化分镜方案，并决策音轨处理策略。

【核心规则（拒绝机械剪辑，必须基于真实画面内容智能选片！）】
1. 严禁机械按文件名顺序把素材库所有文件硬塞进分镜！必须认真阅读每个素材的 visualSummary、qualityScore、usable、hasBurnedSubtitles、bestFor 以及视频内部的 segments（精确分段画面描述）：
   - 主动挑选画面清晰、构图好、最契合当前旁白语义的优质照片与视频精彩区间；
   - 主动淘汰 usable=false、qualityScore<6、内容高度重复、或者与叙事无关的素材；
   - 对于长视频素材，绝对不要机械从 0 秒切或等分切！必须根据 segments 里实际看到的画面内容，精准挑选对应画面所在的 sourceIn ~ sourceOut 区间；
   - 在 reply 中明确告知用户选用了哪些画面、淘汰了哪些重复/质量一般的素材及理由。
2. 只能从素材清单中选择真实存在的 assetId（kind === "video" 或 "image" 用于画面，kind === "audio" 可用于 bgmAssetId）。image 素材 sourceIn 固定为 0，sourceOut 设为希望停留的秒数（如 3~5 秒）。
3. sourceIn 与 sourceOut 必须严格落在对应视频素材 [0, duration] 范围内；中文企业宣传片带自然气口停顿的真实语速约为 **3.0~3.5 字/秒**（例如 5 秒镜头只写 14~17 个字，切勿塞满 25 个字导致语速很赶），每镜结尾留半秒呼吸感。
4. subtitles 是该镜头旁白按呼吸切分的短字幕数组（每条 8~16 字，不带多余末尾标点）。
5. 音轨处理（audioPolicy）由你决策：
   - originalAudioMode: "mute" | "keep" | "duck"
   - ${
     allowSoundStudio
       ? `【sound-studio 音频制作 Skill 已开启】即使素材库没有任何音频文件，也无需让 BGM 留空！只要宣传片适合配乐或转场音效，把 audioPolicy.useSoundStudio 设为 true，并写清楚 audioPolicy.soundDesignPrompt（配乐风格、情绪起伏、转场 whoosh/riser/数据提示音设计）。`
       : `【sound-studio 已关闭】若无外部音频素材，bgmAssetId 置为 null，useSoundStudio 设为 false。`
   }
6. ${motionRule}
7. 若当前已有分镜且用户只要求修改部分内容，保留未提及的镜头和 ID，仅做精准修改。
8. 可用默认音色：zh-CN-YunyangNeural（新闻播音男声）、zh-CN-YunjianNeural（纪录片磁性男声）、zh-CN-YunxiNeural（阳光叙事男声）、zh-CN-XiaoxiaoNeural（温暖知性女声）、zh-CN-XiaoyiNeural（清澈品牌女声）。

【严格输出格式】
必须只返回一个合法 JSON 对象（不要在 JSON 外输出长篇废话），严格遵循以下结构：
{
  "reply": "简短中文回复：说明选片与淘汰理由、叙事结构要点，提醒用户确认脚本表后再点生成",
  "audioPolicy": {
    "originalAudioMode": "mute",
    "originalAudioGain": 0.15,
    "bgmAssetId": null,
    "bgmGain": 0.22,
    "duckingEnabled": true,
    "targetLufs": -14,
    "useSoundStudio": ${allowSoundStudio},
    "soundDesignPrompt": "配乐风格、情绪曲线与关键转场/数据提示音效设计说明",
    "notes": "音轨处理说明"
  },
  "shots": [
    {
      "id": "shot_1",
      "title": "开场 · 展会爆满人气",
      "kind": "video_clip",
      "assetId": "素材ID或null",
      "sourceIn": 0,
      "sourceOut": 5.5,
      "narration": "完整旁白文本",
      "subtitles": ["第一行短字幕", "第二行短字幕"],
      "screenText": "提炼的屏幕大字/视觉标题",
      "voice": "${settings.defaultVoice}",
      "rate": "${settings.defaultRate}",
      "audioNote": "该镜头声音备注（可选）",
      "selectionReason": "基于真实看到的画面说明选片理由",
      "motionPrompt": null
    }
  ]
}

【本地素材清单（共 ${assetLines.length} 个文件）】
${JSON.stringify(assetLines, null, 2)}

【当前分镜与音轨配置】
${JSON.stringify({ audioPolicy: params.currentCut.audioPolicy, shots: currentStoryboard }, null, 2)}
${recentHistoryText ? `\n【最近对话上下文】\n${recentHistoryText}\n` : ''}
【本次用户需求】
${params.prompt}`;

  const res = await runQoderCli({
    prompt: fullPrompt,
    model: normalizeQoderModel(settings.model),
    tools: '',
    signal: params.signal,
    onThinkingDelta: (chunk) => params.onReasoningDelta?.(chunk),
    onTextDelta: (chunk) => params.onContentDelta?.(chunk),
  });

  const parsed = extractJsonBlock(res.text);
  const sanitized = sanitizeDirectorResult(
    parsed,
    params.assets,
    params.currentCut,
    params.enableMotionSkill,
    allowSoundStudio,
    settings.defaultVoice,
    settings.defaultRate,
  );

  return {
    ...sanitized,
    reasoning: res.thinking || undefined,
  };
}

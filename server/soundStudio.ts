import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CutItem } from '../shared/types.js';
import { MIX_DIR, ensureDataDirs, loadSettings } from './config.js';
import { getMediaBinDirs, resolveFfmpegBin, runBin } from './ffmpeg.js';
import { getCutTimelineLayout } from './mixer.js';
import { isBinAccessible } from './qoder.js';

export function getPythonBinDir(): string[] {
  const settings = loadSettings();
  if (settings.pythonPath && path.isAbsolute(settings.pythonPath) && fs.existsSync(settings.pythonPath)) {
    return [path.dirname(settings.pythonPath)];
  }
  return [];
}

export function isSoundStudioAvailable(): boolean {
  const settings = loadSettings();
  return fs.existsSync(path.join(settings.soundStudioSkillPath, 'SKILL.md'));
}

/**
 * Invokes Qoder CLI with the sound-studio skill to compose a tailored promo BGM + transition SFX bed
 * matched to the exact storyboard cue timeline (cached by storyboard + prompt signature).
 */
export async function generateSoundStudioBed(params: {
  cut: CutItem;
  onLog?: (msg: string) => void;
}): Promise<{ wavPath: string }> {
  ensureDataDirs();
  const settings = loadSettings();
  const skillDir = settings.soundStudioSkillPath;
  const skillMd = path.join(skillDir, 'SKILL.md');

  if (!isBinAccessible(settings.qoderCliPath)) {
    throw new Error(`未找到 Qoder CLI：${settings.qoderCliPath}`);
  }
  if (!fs.existsSync(skillMd)) {
    throw new Error(`未找到 sound-studio Skill：${skillMd}`);
  }

  const layout = getCutTimelineLayout(params.cut);
  const totalDuration = layout.length > 0 ? layout[layout.length - 1].timelineEnd : 30;
  const designPrompt =
    params.cut.audioPolicy.soundDesignPrompt?.trim() ||
    '现代科技感企业宣传片配乐与柔和转场音效，人声旁白为主角，配乐层次克制不抢人声，节奏随分段渐进并在收尾自然落版。';

  const sig = crypto
    .createHash('sha1')
    .update(
      JSON.stringify({
        v: 1,
        totalDuration: Math.round(totalDuration * 10) / 10,
        designPrompt,
        cues: layout.map((l) => ({
          start: l.timelineStart,
          end: l.timelineEnd,
          title: l.shot.title,
          note: l.shot.audioNote || '',
        })),
      }),
    )
    .digest('hex')
    .slice(0, 14);

  const cachedWav = path.join(MIX_DIR, `soundstudio_${sig}.wav`);
  if (fs.existsSync(cachedWav)) {
    params.onLog?.('[sound-studio] 命中本地音频缓存，跳过重复合成');
    return { wavPath: cachedWav };
  }

  const workDir = path.join(MIX_DIR, `ss_work_${sig}`);
  fs.mkdirSync(workDir, { recursive: true });
  const outRaw = path.join(workDir, 'bed_raw.wav');

  const cueLines = layout
    .map(
      (l, i) =>
        `- 镜头 #${i + 1} (${l.timelineStart.toFixed(1)}s ~ ${l.timelineEnd.toFixed(1)}s) 「${l.shot.title}」${
          l.shot.audioNote ? ` · 声音提示：${l.shot.audioNote}` : ''
        }`,
    )
    .join('\n');

  const pythonCmd = settings.pythonPath && fs.existsSync(settings.pythonPath) ? settings.pythonPath : 'python';
  const prompt = [
    `请先阅读技能文档 ${skillMd}，使用 sound-studio 为这支企业宣传片制作一条完整的配乐 + 轻量转场/重点提示音效音轨（不含人声旁白，人声将由主工作台在下游做闪避与 -14 LUFS 混音）。`,
    `技术环境：Python 命令为 "${pythonCmd}"（已具备 numpy 与 ffmpeg，属于 Tier 1），sound.py 在 ${path.join(skillDir, 'scripts', 'sound.py')}。`,
    `具体要求：`,
    `- 音频总时长：严格等于 ${totalDuration.toFixed(2)} 秒，48kHz 双声道 WAV，输出文件到：bed_raw.wav（当前工作目录根目录）`,
    `- 声音风格要求：${designPrompt}`,
    `- 画面与镜头落点表：\n${cueLines}`,
    `- 注意事项：本音频将作为人声底床送入下游混音器做人声闪避和母带，因此只控峰值在 -1 dBTP 以内、不要压爆响度；避免密集抢人声的高频主旋律，在镜头切换与高潮点适当加入柔和的 whoosh / riser / 轻提示音；最后跑 sound.py check bed_raw.wav 确认无削波无异常。`,
  ].join('\n');

  const extraDirs = [...getMediaBinDirs(), ...getPythonBinDir()];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [...extraDirs, process.env.PATH || ''].filter(Boolean).join(path.delimiter),
  };

  params.onLog?.(`[sound-studio] 正在调用 Qoder CLI 制作 ${totalDuration.toFixed(1)}s 专属配乐与音效...`);

  const args = [
    '-p',
    '--permission-mode',
    'bypass_permissions',
    '--no-session-persistence',
    '--add-dir',
    skillDir,
    '-w',
    workDir,
    '-o',
    'stream-json',
    '--',
    prompt,
  ];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(settings.qoderCliPath, args, {
      cwd: workDir,
      env,
      windowsHide: true,
    });

    let stdoutBuf = '';
    child.stdout.on('data', (buf: Buffer) => {
      stdoutBuf += buf.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('{')) {
          try {
            const evt = JSON.parse(line) as Record<string, unknown>;
            if (evt.type === 'assistant') {
              const content = Array.isArray((evt.message as Record<string, unknown>)?.content)
                ? ((evt.message as Record<string, unknown>).content as Array<Record<string, unknown>>)
                : [];
              for (const b of content) {
                if (b.type === 'tool_use') {
                  params.onLog?.(`[sound-studio 工具] ${String(b.name || '')}`);
                } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
                  params.onLog?.(`[sound-studio] ${b.text.trim().slice(0, 180)}`);
                }
              }
            }
          } catch {
            // ignore
          }
        } else {
          params.onLog?.(`[sound-studio] ${line.slice(0, 220)}`);
        }
      }
    });

    child.stderr.on('data', (buf: Buffer) => {
      for (const rawLine of buf.toString('utf8').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line) params.onLog?.(`[sound-studio err] ${line.slice(0, 220)}`);
      }
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (fs.existsSync(outRaw)) {
        resolve();
        return;
      }
      // Fallback: find any .wav generated in workDir
      const wavs = fs.readdirSync(workDir).filter((f) => f.toLowerCase().endsWith('.wav'));
      if (wavs.length > 0) {
        fs.copyFileSync(path.join(workDir, wavs[0]), outRaw);
        resolve();
        return;
      }
      reject(new Error(`sound-studio 执行退出码 ${code}，未产出音频 WAV 文件`));
    });
  });

  // Normalize format to 48kHz stereo PCM WAV into cache
  const norm = await runBin(resolveFfmpegBin(), [
    '-y',
    '-i',
    outRaw,
    '-t',
    totalDuration.toFixed(3),
    '-ar',
    '48000',
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    cachedWav,
  ]);
  if (norm.code !== 0 || !fs.existsSync(cachedWav)) {
    throw new Error(`sound-studio 音频标准化失败: ${norm.stderr.slice(-300)}`);
  }

  try {
    fs.rmSync(workDir, { recursive: true, force: true });
  } catch {
    // ignore
  }

  params.onLog?.('[sound-studio] 专属配乐与音效生成完成，准备进入人声闪避混音');
  return { wavPath: cachedWav };
}

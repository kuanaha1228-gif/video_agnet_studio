import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import type { ShotItem, SubtitleChunk } from '../shared/types.js';
import { TTS_CACHE_DIR, ensureDataDirs } from './config.js';
import { probeMedia, resolveFfmpegBin, runBin } from './ffmpeg.js';

export interface TtsProvider {
  synthesize(params: {
    text: string;
    voice: string;
    rate: string;
    outMp3Path: string;
  }): Promise<void>;
}

function cleanTtsText(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, '，')
    .replace(/[<>&]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

class EdgeTtsProvider implements TtsProvider {
  async synthesize(params: {
    text: string;
    voice: string;
    rate: string;
    outMp3Path: string;
  }): Promise<void> {
    const text = cleanTtsText(params.text);
    if (!text) throw new Error('旁白文本为空');

    const tts = new MsEdgeTTS();
    await tts.setMetadata(
      params.voice || 'zh-CN-YunyangNeural',
      OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
    );

    const { audioStream } = tts.toStream(text, {
      rate: params.rate || '+0%',
    });

    await new Promise<void>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { tts.close(); } catch { /* ignore */ }
          reject(new Error('edge-tts 合成超时（25s）'));
        }
      }, 25000);

      audioStream.on('data', (chunk: Buffer) => chunks.push(chunk));
      audioStream.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { tts.close(); } catch { /* ignore */ }
        try {
          const buf = Buffer.concat(chunks);
          if (buf.length < 256) {
            reject(new Error('edge-tts 返回音频过短或为空'));
            return;
          }
          fs.writeFileSync(params.outMp3Path, buf);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      audioStream.on('error', (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { tts.close(); } catch { /* ignore */ }
        reject(err);
      });
    });
  }
}

const activeProvider: TtsProvider = new EdgeTtsProvider();

// Serialize edge-tts requests globally with gentle pacing to avoid Microsoft rate-limit disconnects
let ttsQueueTail: Promise<void> = Promise.resolve();
let lastTtsEndAt = 0;

function runSerializedTts<T>(fn: () => Promise<T>): Promise<T> {
  const run = async () => {
    const gap = 300 - (Date.now() - lastTtsEndAt);
    if (gap > 0) {
      await new Promise((r) => setTimeout(r, gap));
    }
    try {
      return await fn();
    } finally {
      lastTtsEndAt = Date.now();
    }
  };
  const next = ttsQueueTail.then(run, run);
  ttsQueueTail = next.then(() => undefined, () => undefined);
  return next;
}

export function splitNarrationToSubtitles(narration: string, explicitSubtitles?: string[]): string[] {
  if (explicitSubtitles && explicitSubtitles.length > 0) {
    const cleaned = explicitSubtitles.map((s) => s.trim()).filter(Boolean);
    if (cleaned.length > 0) return cleaned;
  }
  const text = narration.trim();
  if (!text) return [];

  const rough = text
    .split(/(?<=[。！？；，、!?;\n])/)
    .map((s) => s.trim())
    .filter(Boolean);

  const lines: string[] = [];
  for (const part of rough) {
    if (part.length <= 18) {
      lines.push(part.replace(/[，、。；]$/, ''));
    } else {
      for (let i = 0; i < part.length; i += 16) {
        lines.push(part.slice(i, i + 16).replace(/[，、。；]$/, ''));
      }
    }
  }
  return lines.filter(Boolean);
}

async function synthesizeFullTextCached(text: string, voice: string, rate: string): Promise<{
  hash: string;
  wavPath: string;
  duration: number;
}> {
  ensureDataDirs();
  const cleaned = cleanTtsText(text);
  const hash = crypto
    .createHash('sha256')
    .update(`edge-shot-v2|${voice}|${rate}|${cleaned}`)
    .digest('hex')
    .slice(0, 16);

  const mp3Path = path.join(TTS_CACHE_DIR, `shot_${hash}.mp3`);
  const wavPath = path.join(TTS_CACHE_DIR, `shot_${hash}.wav`);

  if (!fs.existsSync(wavPath)) {
    await runSerializedTts(async () => {
      if (fs.existsSync(wavPath)) return;
      let lastErr: unknown;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await activeProvider.synthesize({ text: cleaned, voice, rate, outMp3Path: mp3Path });
          const ff = resolveFfmpegBin();
          const conv = await runBin(ff, [
            '-y',
            '-i',
            mp3Path,
            '-ar',
            '48000',
            '-ac',
            '2',
            '-c:a',
            'pcm_s16le',
            wavPath,
          ]);
          if (conv.code !== 0) {
            throw new Error(`ffmpeg wav convert failed: ${conv.stderr}`);
          }
          try { fs.unlinkSync(mp3Path); } catch { /* ignore */ }
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          try { fs.unlinkSync(mp3Path); } catch { /* ignore */ }
          const backoffMs = 900 * (attempt + 1);
          await new Promise((r) => setTimeout(r, backoffMs));
        }
      }
      if (lastErr) throw lastErr;
    });
  }

  const info = await probeMedia(wavPath);
  return { hash, wavPath, duration: info.duration };
}

/**
 * Synthesizes the entire shot narration in ONE smooth TTS request (natural prosody,
 * 3x fewer requests, avoids Microsoft Edge TTS rate-limit disconnects), then aligns
 * subtitle chunks proportionally across the real measured WAV duration.
 */
export async function synthesizeShotNarration(shot: ShotItem): Promise<ShotItem> {
  const fullText = shot.narration.trim();
  const lines = splitNarrationToSubtitles(fullText, shot.subtitles);
  if (!fullText || lines.length === 0) {
    return {
      ...shot,
      generatedChunks: [],
      generatedAudioUrl: null,
      generatedAudioFile: null,
      generatedAudioDuration: 0,
      durationMismatch: false,
    };
  }

  const voice = shot.voice || 'zh-CN-YunyangNeural';
  const rate = shot.rate || '+0%';

  const synth = await synthesizeFullTextCached(fullText, voice, rate);
  const totalDuration = synth.duration;

  // Distribute real measured duration across subtitle lines by spoken character weight
  const weights = lines.map((line) => Math.max(2, line.replace(/\s+/g, '').length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  const chunks: SubtitleChunk[] = [];
  let cursor = 0;
  for (let i = 0; i < lines.length; i++) {
    const startOffset = Math.round(cursor * 1000) / 1000;
    const dur = i === lines.length - 1
      ? Math.max(0.1, Math.round((totalDuration - cursor) * 1000) / 1000)
      : Math.round((totalDuration * (weights[i] / totalWeight)) * 1000) / 1000;
    cursor += dur;
    const endOffset = Math.min(totalDuration, Math.round(cursor * 1000) / 1000);

    chunks.push({
      id: `${shot.id}_sub_${i + 1}`,
      text: lines[i],
      startOffset,
      endOffset,
      duration: Math.round((endOffset - startOffset) * 1000) / 1000,
    });
  }

  const clipDuration = shot.kind === 'motion_showreel'
    ? (shot.motionDuration || 5)
    : Math.max(0.2, shot.sourceOut - shot.sourceIn);

  return {
    ...shot,
    subtitles: lines,
    generatedChunks: chunks,
    generatedAudioFile: synth.wavPath,
    generatedAudioUrl: `/api/tts-cache/shot_${synth.hash}.wav`,
    generatedAudioDuration: totalDuration,
    durationMismatch: totalDuration > clipDuration + 0.35,
  };
}

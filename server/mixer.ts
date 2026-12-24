import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AssetItem, CutItem, ShotItem } from '../shared/types.js';
import { MIX_DIR, ensureDataDirs } from './config.js';
import { resolveFfmpegBin, runBin } from './ffmpeg.js';

export const NARRATION_LEAD_IN_SEC = 0.12;
export const NARRATION_BREATH_PAD_SEC = 0.55;

export function getShotEffectiveDuration(shot: ShotItem): number {
  const baseClipDur = shot.kind === 'motion_showreel'
    ? Math.max(0.5, shot.motionDuration || 4)
    : Math.max(0.5, shot.sourceOut - shot.sourceIn);

  // Voice-driven timeline: never let narration overlap into the next shot or get clipped!
  const voiceNeeded =
    shot.generatedAudioDuration && shot.generatedAudioDuration > 0
      ? shot.generatedAudioDuration + NARRATION_BREATH_PAD_SEC
      : 0;

  const finalDur = Math.max(baseClipDur, voiceNeeded);
  return Math.round(finalDur * 1000) / 1000;
}

export function getCutTimelineLayout(cut: CutItem): Array<{
  shot: ShotItem;
  timelineStart: number;
  timelineEnd: number;
  duration: number;
}> {
  let cursor = 0;
  return cut.shots.map((shot) => {
    const duration = getShotEffectiveDuration(shot);
    const start = Math.round(cursor * 1000) / 1000;
    cursor += duration;
    const end = Math.round(cursor * 1000) / 1000;
    return { shot, timelineStart: start, timelineEnd: end, duration };
  });
}

/**
 * Builds the full mixed preview/export WAV track combining:
 * 1) Narration track aligned precisely to each shot's timelineStart
 * 2) Optional original video audio according to audioPolicy.originalAudioMode
 * 3) Optional BGM looped/trimmed with sidechain ducking under narration
 * 4) Loudness normalization to targetLufs (default -14 LUFS)
 */
export async function buildCutMixedAudio(cut: CutItem, assets: AssetItem[]): Promise<{
  mixedFile: string;
  mixedUrl: string;
  totalDuration: number;
}> {
  ensureDataDirs();
  const ff = resolveFfmpegBin();
  const assetMap = new Map(assets.map((a) => [a.id, a]));
  const layout = getCutTimelineLayout(cut);
  const totalDuration = layout.length > 0 ? layout[layout.length - 1].timelineEnd : 0;

  if (totalDuration <= 0) {
    throw new Error('当前分镜没有有效镜头，无法混音');
  }

  const sig = crypto
    .createHash('sha1')
    .update(JSON.stringify({
      policy: cut.audioPolicy,
      shots: layout.map((l) => ({
        id: l.shot.id,
        start: l.timelineStart,
        dur: l.duration,
        assetId: l.shot.assetId,
        in: l.shot.sourceIn,
        out: l.shot.sourceOut,
        audioFile: l.shot.generatedAudioFile,
      })),
    }))
    .digest('hex')
    .slice(0, 14);

  const outWav = path.join(MIX_DIR, `mix_${cut.cutId}_${sig}.wav`);
  const outUrl = `/api/mix/mix_${cut.cutId}_${sig}.wav`;
  if (fs.existsSync(outWav)) {
    return { mixedFile: outWav, mixedUrl: outUrl, totalDuration };
  }

  const args: string[] = ['-y'];
  const filterParts: string[] = [];
  let inputIdx = 0;

  // Input 0: silent base bed of totalDuration
  args.push('-f', 'lavfi', '-t', totalDuration.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo');
  const silenceIdx = inputIdx++;

  // Narration inputs
  const narrLabels: string[] = [];
  for (const entry of layout) {
    const f = entry.shot.generatedAudioFile;
    if (f && fs.existsSync(f)) {
      args.push('-i', f);
      const idx = inputIdx++;
      const delayMs = Math.round((entry.timelineStart + NARRATION_LEAD_IN_SEC) * 1000);
      const label = `n${idx}`;
      filterParts.push(
        `[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${delayMs}|${delayMs}[${label}]`,
      );
      narrLabels.push(`[${label}]`);
    }
  }

  // Merge all narration clips into [voice_bus]
  let hasVoice = false;
  if (narrLabels.length === 1) {
    filterParts.push(`${narrLabels[0]}apad=whole_dur=${totalDuration.toFixed(3)},atrim=0:${totalDuration.toFixed(3)}[voice_bus]`);
    hasVoice = true;
  } else if (narrLabels.length > 1) {
    filterParts.push(
      `${narrLabels.join('')}amix=inputs=${narrLabels.length}:duration=longest:normalize=0,apad=whole_dur=${totalDuration.toFixed(3)},atrim=0:${totalDuration.toFixed(3)}[voice_bus]`,
    );
    hasVoice = true;
  }

  // Original video audio (when not muted)
  const policy = cut.audioPolicy;
  const origLabels: string[] = [];
  if (policy.originalAudioMode !== 'mute' && policy.originalAudioGain > 0.001) {
    for (const entry of layout) {
      if (entry.shot.kind !== 'video_clip' || !entry.shot.assetId) continue;
      const asset = assetMap.get(entry.shot.assetId);
      if (!asset || !asset.hasAudio || !fs.existsSync(asset.fullPath)) continue;

      args.push('-ss', entry.shot.sourceIn.toFixed(3), '-t', entry.duration.toFixed(3), '-i', asset.fullPath);
      const idx = inputIdx++;
      const delayMs = Math.round(entry.timelineStart * 1000);
      const label = `o${idx}`;
      filterParts.push(
        `[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${policy.originalAudioGain.toFixed(3)},adelay=${delayMs}|${delayMs}[${label}]`,
      );
      origLabels.push(`[${label}]`);
    }
  }

  let hasOrig = false;
  if (origLabels.length === 1) {
    filterParts.push(`${origLabels[0]}apad=whole_dur=${totalDuration.toFixed(3)},atrim=0:${totalDuration.toFixed(3)}[orig_raw]`);
    hasOrig = true;
  } else if (origLabels.length > 1) {
    filterParts.push(
      `${origLabels.join('')}amix=inputs=${origLabels.length}:duration=longest:normalize=0,apad=whole_dur=${totalDuration.toFixed(3)},atrim=0:${totalDuration.toFixed(3)}[orig_raw]`,
    );
    hasOrig = true;
  }

  // BGM input
  let hasBgm = false;
  const bgmFile = policy.bgmPath || (policy.bgmAssetId ? assetMap.get(policy.bgmAssetId)?.fullPath : null);
  if (bgmFile && fs.existsSync(bgmFile) && policy.bgmGain > 0.001) {
    args.push('-stream_loop', '-1', '-t', totalDuration.toFixed(3), '-i', bgmFile);
    const idx = inputIdx++;
    const fadeOutStart = Math.max(0, totalDuration - 1.5);
    filterParts.push(
      `[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${policy.bgmGain.toFixed(3)},afade=t=in:st=0:d=0.8,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=1.5[bgm_raw]`,
    );
    hasBgm = true;
  }

  // Combine buses with optional sidechain ducking when voice exists
  const finalInputs: string[] = [];

  if (hasVoice) {
    // Split voice bus if needed for sidechain triggers
    const needOrigDuck = hasOrig && policy.originalAudioMode === 'duck';
    const needBgmDuck = hasBgm && policy.duckingEnabled;
    const splits = 1 + (needOrigDuck ? 1 : 0) + (needBgmDuck ? 1 : 0);

    if (splits === 1) {
      finalInputs.push('[voice_bus]');
    } else {
      const splitOut = ['[voice_main]'];
      if (needOrigDuck) splitOut.push('[voice_sc_orig]');
      if (needBgmDuck) splitOut.push('[voice_sc_bgm]');
      filterParts.push(`[voice_bus]asplit=${splits}${splitOut.join('')}`);
      finalInputs.push('[voice_main]');
    }

    if (hasOrig) {
      if (needOrigDuck) {
        filterParts.push(`[orig_raw][voice_sc_orig]sidechaincompress=threshold=0.02:ratio=6:attack=40:release=300[orig_bus]`);
        finalInputs.push('[orig_bus]');
      } else {
        finalInputs.push('[orig_raw]');
      }
    }

    if (hasBgm) {
      if (needBgmDuck) {
        filterParts.push(`[bgm_raw][voice_sc_bgm]sidechaincompress=threshold=0.02:ratio=5:attack=40:release=350[bgm_bus]`);
        finalInputs.push('[bgm_bus]');
      } else {
        finalInputs.push('[bgm_raw]');
      }
    }
  } else {
    if (hasOrig) finalInputs.push('[orig_raw]');
    if (hasBgm) finalInputs.push('[bgm_raw]');
  }

  const targetLufs = policy.targetLufs || -14;

  if (finalInputs.length === 0) {
    // Pure silence
    filterParts.push(`[${silenceIdx}:a]anull[out_a]`);
  } else if (finalInputs.length === 1) {
    filterParts.push(`${finalInputs[0]}loudnorm=I=${targetLufs}:TP=-1.5:LRA=11[out_a]`);
  } else {
    filterParts.push(
      `${finalInputs.join('')}amix=inputs=${finalInputs.length}:duration=first:normalize=0,loudnorm=I=${targetLufs}:TP=-1.5:LRA=11[out_a]`,
    );
  }

  args.push(
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[out_a]',
    '-t',
    totalDuration.toFixed(3),
    '-ar',
    '48000',
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    outWav,
  );

  const res = await runBin(ff, args);
  if (res.code !== 0) {
    throw new Error(`混音失败: ${res.stderr.slice(-600)}`);
  }

  return { mixedFile: outWav, mixedUrl: outUrl, totalDuration };
}

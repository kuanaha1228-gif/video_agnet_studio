import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AssetItem, CutItem, ExportJob, ProjectData } from '../shared/types.js';
import { EXPORT_DIR, ensureDataDirs, getServerCapabilities } from './config.js';
import { resolveFfmpegBin, runBin } from './ffmpeg.js';
import { NARRATION_LEAD_IN_SEC, buildCutMixedAudio, getCutTimelineLayout } from './mixer.js';

const exportJobs = new Map<string, ExportJob>();

interface QueuedExport {
  job: ExportJob;
  project: ProjectData;
  cut: CutItem;
  burnSubtitles: boolean;
}

const exportQueue: QueuedExport[] = [];
let activeExports = 0;

function drainExportQueue() {
  const maxConc = getServerCapabilities().maxConcurrentExports;
  while (activeExports < maxConc && exportQueue.length > 0) {
    const item = exportQueue.shift()!;
    activeExports++;
    item.job.status = 'running';
    item.job.progress = 5;
    item.job.stage = '准备音轨混音与标准化镜头...';
    void runExport(item.job, item.project, item.cut, item.burnSubtitles).finally(() => {
      activeExports--;
      drainExportQueue();
    });
  }
}

export function getExportJob(jobId: string): ExportJob | undefined {
  return exportJobs.get(jobId);
}

function formatAssTime(sec: number): string {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const whole = Math.floor(s % 60);
  const cs = Math.floor((s - Math.floor(s)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\r?\n/g, '\\N');
}

function getDefaultSubtitleFont(): string {
  if (process.platform === 'darwin') return 'PingFang SC';
  if (process.platform === 'win32') return 'Microsoft YaHei';
  return 'Noto Sans CJK SC';
}

function buildAssSubtitles(cut: CutItem, width: number, height: number): string {
  const layout = getCutTimelineLayout(cut);
  const fontSize = Math.max(28, Math.round(height * 0.044));
  const marginV = Math.round(height * 0.068);
  const fontName = getDefaultSubtitleFont();

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: PromoSub,${fontName},${fontSize},&H00FFFFFF,&H0000FFFF,&H00141418,&H64000000,1,0,0,0,100,100,1,0,1,2.6,1.2,2,48,48,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const lines: string[] = [];
  for (const entry of layout) {
    const chunks = entry.shot.generatedChunks;
    if (chunks && chunks.length > 0) {
      for (const ch of chunks) {
        const start = entry.timelineStart + NARRATION_LEAD_IN_SEC + ch.startOffset;
        const end = Math.min(entry.timelineEnd, entry.timelineStart + NARRATION_LEAD_IN_SEC + ch.endOffset);
        if (end > start + 0.05 && ch.text.trim()) {
          lines.push(
            `Dialogue: 0,${formatAssTime(start)},${formatAssTime(end)},PromoSub,,0,0,0,,${escapeAssText(ch.text.trim())}`,
          );
        }
      }
    } else if (entry.shot.subtitles && entry.shot.subtitles.length > 0) {
      const slice = entry.duration / entry.shot.subtitles.length;
      entry.shot.subtitles.forEach((txt, i) => {
        const start = entry.timelineStart + i * slice;
        const end = entry.timelineStart + (i + 1) * slice;
        if (txt.trim()) {
          lines.push(
            `Dialogue: 0,${formatAssTime(start)},${formatAssTime(end)},PromoSub,,0,0,0,,${escapeAssText(txt.trim())}`,
          );
        }
      });
    }
  }

  return header + lines.join('\n') + '\n';
}

export function startExportJob(params: {
  project: ProjectData;
  cut: CutItem;
  burnSubtitles: boolean;
}): ExportJob {
  ensureDataDirs();
  const jobId = 'exp_' + crypto.randomBytes(5).toString('hex');
  const job: ExportJob = {
    jobId,
    projectId: params.project.projectId,
    cutId: params.cut.cutId,
    status: 'queued',
    progress: 0,
    stage: '排队等待渲染资源...',
    logs: [],
  };
  exportJobs.set(jobId, job);

  exportQueue.push({
    job,
    project: structuredClone(params.project),
    cut: structuredClone(params.cut),
    burnSubtitles: params.burnSubtitles,
  });
  drainExportQueue();
  return job;
}

async function runExport(
  job: ExportJob,
  project: ProjectData,
  cut: CutItem,
  burnSubtitles: boolean,
): Promise<void> {
  try {
    const ff = resolveFfmpegBin();
    const { width, height, fps } = project.targetSpec;
    const assetMap = new Map<string, AssetItem>(project.assets.map((a) => [a.id, a]));
    const layout = getCutTimelineLayout(cut);

    if (layout.length === 0) {
      throw new Error('分镜为空，无法导出');
    }

    job.stage = '正在合成混音音轨（人声 + 原声 + BGM 闪避）...';
    job.progress = 15;
    const mixed = await buildCutMixedAudio(cut, project.assets);

    const workDir = path.join(EXPORT_DIR, job.jobId);
    fs.mkdirSync(workDir, { recursive: true });
    const segmentFiles: string[] = [];

    for (let i = 0; i < layout.length; i++) {
      const entry = layout[i];
      job.stage = `正在标准化第 ${i + 1}/${layout.length} 个镜头：${entry.shot.title}`;
      job.progress = Math.round(20 + (i / layout.length) * 50);

      const segOut = path.join(workDir, `seg_${String(i).padStart(3, '0')}.mp4`);
      let sourceFile: string | null = null;
      let isImageSource = false;
      let sourceAvailDur = entry.duration;
      let startSec = 0;

      if (entry.shot.kind === 'motion_showreel') {
        if (entry.shot.motionVideoPath && fs.existsSync(entry.shot.motionVideoPath)) {
          sourceFile = entry.shot.motionVideoPath;
          startSec = 0;
        }
      } else if (entry.shot.assetId) {
        const asset = assetMap.get(entry.shot.assetId);
        if (asset && fs.existsSync(asset.fullPath)) {
          sourceFile = asset.fullPath;
          isImageSource = asset.kind === 'image';
          startSec = isImageSource ? 0 : entry.shot.sourceIn;
          sourceAvailDur = isImageSource
            ? entry.duration
            : Math.max(0.5, (asset.duration || entry.duration) - startSec);
        }
      }

      const padSec = !isImageSource ? Math.max(0, entry.duration - sourceAvailDur) : 0;
      const padFilter = padSec > 0.05 ? `,tpad=stop_mode=clone:stop_duration=${(padSec + 0.2).toFixed(3)}` : '';
      const scaleFilter = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=${fps},setsar=1,format=yuv420p${padFilter}`;

      let res;
      if (sourceFile && isImageSource) {
        // Static photo asset: loop image smoothly for exact shot duration
        res = await runBin(ff, [
          '-y',
          '-loop',
          '1',
          '-t',
          entry.duration.toFixed(3),
          '-i',
          sourceFile,
          '-an',
          '-vf',
          scaleFilter,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '18',
          '-pix_fmt',
          'yuv420p',
          segOut,
        ]);
      } else if (sourceFile) {
        res = await runBin(ff, [
          '-y',
          '-ss',
          startSec.toFixed(3),
          '-i',
          sourceFile,
          '-t',
          entry.duration.toFixed(3),
          '-an',
          '-vf',
          scaleFilter,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '18',
          segOut,
        ]);
      } else {
        res = await runBin(ff, [
          '-y',
          '-f',
          'lavfi',
          '-t',
          entry.duration.toFixed(3),
          '-i',
          `color=c=0x0d0f14:s=${width}x${height}:r=${fps}`,
          '-an',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '18',
          '-pix_fmt',
          'yuv420p',
          segOut,
        ]);
      }

      if (res.code !== 0) {
        throw new Error(`镜头 ${entry.shot.title} 标准化失败: ${res.stderr.slice(-400)}`);
      }
      segmentFiles.push(segOut);
    }

    job.stage = '正在拼接视频并烧录字幕与音轨...';
    job.progress = 78;

    const listFile = path.join(workDir, 'concat.txt');
    fs.writeFileSync(
      listFile,
      segmentFiles.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
      'utf8',
    );

    const outFilename = `export_${project.projectId}_${cut.cutId}_${Date.now()}.mp4`;
    const outPath = path.join(EXPORT_DIR, outFilename);

    const assPath = path.join(workDir, 'subtitles.ass');
    fs.writeFileSync(assPath, buildAssSubtitles(cut, width, height), 'utf8');

    const finalArgs: string[] = [
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      listFile,
      '-i',
      mixed.mixedFile,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
    ];

    if (burnSubtitles) {
      const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
      finalArgs.push(
        '-vf',
        `ass='${escapedAss}'`,
        '-c:v',
        'libx264',
        '-preset',
        'medium',
        '-crf',
        '18',
        '-pix_fmt',
        'yuv420p',
      );
    } else {
      finalArgs.push('-c:v', 'copy');
    }

    finalArgs.push('-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-shortest', outPath);

    const finalRes = await runBin(ff, finalArgs, {
      onStderr: (chunk) => {
        if (chunk.includes('time=')) {
          job.progress = Math.min(96, job.progress + 1);
        }
      },
    });

    if (finalRes.code !== 0) {
      throw new Error(`最终合成失败: ${finalRes.stderr.slice(-500)}`);
    }

    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }

    job.status = 'done';
    job.progress = 100;
    job.stage = '导出完成';
    job.outputPath = outPath;
    job.outputUrl = `/api/exports/${outFilename}`;
  } catch (err) {
    job.status = 'error';
    job.stage = '导出失败';
    job.error = err instanceof Error ? err.message : String(err);
    job.logs.push(job.error);
  }
}

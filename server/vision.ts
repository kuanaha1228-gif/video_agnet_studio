import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AssetItem, AssetVisualAnalysis, VisualSegment } from '../shared/types.js';
import { DATA_DIR, THUMBS_DIR, ensureDataDirs, loadSettings } from './config.js';
import { resolveFfmpegBin, runBin } from './ffmpeg.js';
import { normalizeQoderModel, runQoderCli } from './qoder.js';

const ANALYSIS_CACHE_DIR = path.join(DATA_DIR, 'analysis-cache');

function ensureAnalysisDir() {
  ensureDataDirs();
  fs.mkdirSync(ANALYSIS_CACHE_DIR, { recursive: true });
}

function getCacheKey(asset: AssetItem, model: string): string {
  return crypto
    .createHash('sha1')
    .update(`qoder-vis-v2|${model}|${asset.fullPath.toLowerCase()}|${asset.sizeBytes}|${asset.duration}`)
    .digest('hex')
    .slice(0, 16);
}

function extractJsonArrayOrObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const arrStart = candidate.indexOf('[');
  const objStart = candidate.indexOf('{');
  if (arrStart !== -1 && (objStart === -1 || arrStart < objStart)) {
    const arrEnd = candidate.lastIndexOf(']');
    if (arrEnd > arrStart) return JSON.parse(candidate.slice(arrStart, arrEnd + 1));
  }
  if (objStart !== -1) {
    const objEnd = candidate.lastIndexOf('}');
    if (objEnd > objStart) return JSON.parse(candidate.slice(objStart, objEnd + 1));
  }
  throw new Error('Qoder 视觉阅片未返回有效 JSON');
}

async function prepareImageFile(asset: AssetItem): Promise<{ filePath: string; sheetUrl: string }> {
  ensureAnalysisDir();
  const outPath = path.join(THUMBS_DIR, `vis_${asset.id}.jpg`);
  if (!fs.existsSync(outPath)) {
    const res = await runBin(resolveFfmpegBin(), [
      '-y',
      '-i',
      asset.fullPath,
      '-vf',
      'scale=768:-2:force_original_aspect_ratio=decrease',
      '-q:v',
      '5',
      outPath,
    ]);
    if (res.code !== 0 || !fs.existsSync(outPath)) {
      return { filePath: asset.fullPath, sheetUrl: `/api/thumbs/vis_${asset.id}.jpg` };
    }
  }
  return { filePath: outPath, sheetUrl: `/api/thumbs/vis_${asset.id}.jpg` };
}

async function prepareVideoContactSheetFile(asset: AssetItem): Promise<{
  filePath: string;
  sheetUrl: string;
  gridDesc: string;
}> {
  ensureAnalysisDir();
  const dur = Math.max(0.5, asset.duration || 1);
  const cols = dur <= 12 ? 2 : 3;
  const rows = dur <= 12 ? 2 : dur <= 45 ? 2 : 3;
  const count = cols * rows;

  const timestamps: number[] = [];
  for (let i = 0; i < count; i++) {
    const ratio = count === 1 ? 0.5 : (i + 0.5) / count;
    timestamps.push(Math.round(dur * ratio * 10) / 10);
  }

  const sheetFile = path.join(THUMBS_DIR, `sheet_${asset.id}_${cols}x${rows}.jpg`);
  if (!fs.existsSync(sheetFile)) {
    const tmpDir = path.join(ANALYSIS_CACHE_DIR, `tmp_${asset.id}_${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
      const ff = resolveFfmpegBin();
      const framePaths: string[] = [];
      for (let i = 0; i < timestamps.length; i++) {
        const frameOut = path.join(tmpDir, `f_${String(i).padStart(2, '0')}.jpg`);
        await runBin(ff, [
          '-y',
          '-ss',
          timestamps[i].toFixed(2),
          '-i',
          asset.fullPath,
          '-frames:v',
          '1',
          '-vf',
          'scale=384:216:force_original_aspect_ratio=decrease,pad=384:216:(ow-iw)/2:(oh-ih)/2:color=0x0b0d12',
          '-q:v',
          '5',
          frameOut,
        ]);
        if (fs.existsSync(frameOut)) framePaths.push(frameOut);
      }

      if (framePaths.length === 0) {
        throw new Error(`无法从视频提取关键帧: ${asset.name}`);
      }

      const tileRes = await runBin(ff, [
        '-y',
        '-framerate',
        '1',
        '-i',
        path.join(tmpDir, 'f_%02d.jpg'),
        '-vf',
        `tile=${cols}x${rows}:padding=4:margin=4:color=0x111827`,
        '-frames:v',
        '1',
        '-q:v',
        '4',
        sheetFile,
      ]);

      if (tileRes.code !== 0 || !fs.existsSync(sheetFile)) {
        fs.copyFileSync(framePaths[0], sheetFile);
      }
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  const cells: string[] = [];
  for (let i = 0; i < count; i++) {
    const segStart = Math.round(((i / count) * dur) * 10) / 10;
    const segEnd = Math.round((((i + 1) / count) * dur) * 10) / 10;
    cells.push(`格${i + 1}(${segStart}s~${segEnd}s)`);
  }

  return {
    filePath: sheetFile,
    sheetUrl: `/api/thumbs/sheet_${asset.id}_${cols}x${rows}.jpg`,
    gridDesc: `${cols}列×${rows}行网格图（视频总长 ${dur.toFixed(1)}s）：${cells.join('，')}`,
  };
}

function normalizeParsedAnalysis(
  parsed: Record<string, unknown>,
  asset: AssetItem,
  model: string,
  sheetUrl: string,
): AssetVisualAnalysis {
  const segments: VisualSegment[] | undefined = Array.isArray(parsed.segments)
    ? parsed.segments
      .map((item) => {
        const s = (item ?? {}) as Record<string, unknown>;
        const start = Math.max(0, Math.min(asset.duration, Number(s.start) || 0));
        const end = Math.max(start + 0.5, Math.min(asset.duration || start + 5, Number(s.end) || start + 5));
        return {
          start: Math.round(start * 10) / 10,
          end: Math.round(end * 10) / 10,
          content: String(s.content || '').trim(),
          usable: s.usable !== false,
          score: Math.max(1, Math.min(10, Math.round(Number(s.score) || 7))),
          bestFor: typeof s.bestFor === 'string' ? s.bestFor : undefined,
        };
      })
      .filter((seg) => seg.content)
    : undefined;

  return {
    analyzedAt: new Date().toISOString(),
    model,
    summary: String(parsed.summary || '').trim() || `${asset.folder} / ${asset.name}`,
    usable: parsed.usable !== false,
    qualityScore: Math.max(1, Math.min(10, Math.round(Number(parsed.qualityScore) || 7))),
    hasBurnedSubtitles: Boolean(parsed.hasBurnedSubtitles),
    rejectReason: typeof parsed.rejectReason === 'string' && parsed.rejectReason.trim()
      ? parsed.rejectReason.trim()
      : undefined,
    tags: Array.isArray(parsed.tags) ? parsed.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 6) : [],
    bestFor: typeof parsed.bestFor === 'string' ? parsed.bestFor.trim() : undefined,
    segments,
    contactSheetUrl: sheetUrl,
  };
}

/**
 * Batch visual indexing via Qoder CLI (`--tools Read`):
 * Generates contact sheets / resized images with FFmpeg, then invokes Qoder CLI in small batches (up to 6 assets/call)
 * so Qoder inspects real images using its Read tool with minimal cold-start overhead.
 */
export async function analyzeProjectAssets(
  assets: AssetItem[],
  opts?: { force?: boolean; concurrency?: number },
): Promise<{ assets: AssetItem[]; analyzedCount: number; failedCount: number }> {
  ensureAnalysisDir();
  const settings = loadSettings();
  const model = normalizeQoderModel(settings.model);

  const targets = assets.filter((a) => (a.kind === 'video' || a.kind === 'image') && (opts?.force || !a.analysis));
  if (targets.length === 0) {
    return { assets, analyzedCount: 0, failedCount: 0 };
  }

  let analyzedCount = 0;
  let failedCount = 0;
  const needCli: Array<{
    asset: AssetItem;
    cachePath: string;
    filePath: string;
    sheetUrl: string;
    gridDesc?: string;
  }> = [];

  for (const asset of targets) {
    if (!fs.existsSync(asset.fullPath)) continue;
    const cacheKey = getCacheKey(asset, model);
    const cachePath = path.join(ANALYSIS_CACHE_DIR, `${cacheKey}.json`);
    if (!opts?.force && fs.existsSync(cachePath)) {
      try {
        asset.analysis = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as AssetVisualAnalysis;
        analyzedCount++;
        continue;
      } catch {
        // rebuild
      }
    }

    try {
      if (asset.kind === 'image') {
        const prep = await prepareImageFile(asset);
        needCli.push({ asset, cachePath, filePath: prep.filePath, sheetUrl: prep.sheetUrl });
      } else {
        const prep = await prepareVideoContactSheetFile(asset);
        needCli.push({
          asset,
          cachePath,
          filePath: prep.filePath,
          sheetUrl: prep.sheetUrl,
          gridDesc: prep.gridDesc,
        });
      }
    } catch (err) {
      failedCount++;
      console.error(`[vision] Failed prep ${asset.name}:`, err instanceof Error ? err.message : err);
    }
  }

  // Process in batches of 6 via Qoder CLI Read tool (super fast, few cold starts!)
  const BATCH_SIZE = 6;
  for (let i = 0; i < needCli.length; i += BATCH_SIZE) {
    const batch = needCli.slice(i, i + BATCH_SIZE);
    const itemDesc = batch
      .map(
        (b, idx) =>
          `${idx + 1}. assetId="${b.asset.id}" | 类型=${b.asset.kind} | 文件夹="${b.asset.folder}" | 文件名="${b.asset.name}" | 图片路径="${b.filePath}"${
            b.gridDesc ? ` | ${b.gridDesc}` : ''
          }`,
      )
      .join('\n');

    const prompt = `你是专业企业宣传片审片师。请使用 Read 工具逐一查看下面这 ${batch.length} 个素材图片/视频网格图，客观分析每一个素材的真实画面内容、可用性、质量评分（1~10分）、是否带旧底部硬字幕，如果是视频网格图请按格子时间列出分段 segments。

待审素材列表：
${itemDesc}

看完所有图片后，请只返回一个 JSON 数组（长度严格等于 ${batch.length}，每个元素包含对应 assetId）：
[
  {
    "assetId": "对应素材ID",
    "summary": "25~45字具体画面描述（写清主体、人数/人气、设备细节、文字标识、景别）",
    "usable": true,
    "qualityScore": 8,
    "hasBurnedSubtitles": false,
    "rejectReason": "仅当模糊/过曝/遮挡/无关时填写原因，否则空字符串",
    "tags": ["关键词1", "关键词2"],
    "bestFor": "最适合用于宣传片哪个叙事点",
    "segments": [
      { "start": 0, "end": 10, "content": "仅视频素材填写该时段具体画面", "usable": true, "score": 8, "bestFor": "适用主题" }
    ]
  }
]`;

    try {
      const res = await runQoderCli({
        prompt,
        model,
        tools: 'Read',
        addDirs: [THUMBS_DIR],
      });
      const rawParsed = extractJsonArrayOrObject(res.text);
      const list = Array.isArray(rawParsed) ? rawParsed : [rawParsed];
      const byId = new Map<string, Record<string, unknown>>();
      for (const entry of list) {
        const obj = (entry ?? {}) as Record<string, unknown>;
        if (typeof obj.assetId === 'string') byId.set(obj.assetId, obj);
      }

      for (let bIdx = 0; bIdx < batch.length; bIdx++) {
        const item = batch[bIdx];
        const found = byId.get(item.asset.id) ?? (list[bIdx] as Record<string, unknown> | undefined);
        if (found) {
          const analysis = normalizeParsedAnalysis(found, item.asset, res.model || model, item.sheetUrl);
          item.asset.analysis = analysis;
          fs.writeFileSync(item.cachePath, JSON.stringify(analysis, null, 2), 'utf8');
          analyzedCount++;
        } else {
          failedCount++;
        }
      }
    } catch (err) {
      failedCount += batch.length;
      console.error('[vision] Qoder CLI batch failed:', err instanceof Error ? err.message : err);
    }
  }

  return { assets, analyzedCount, failedCount };
}

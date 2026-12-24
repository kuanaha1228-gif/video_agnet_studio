import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AssetItem, MediaKind } from '../shared/types.js';
import { THUMBS_DIR, ensureDataDirs } from './config.js';
import { probeMedia, resolveFfmpegBin, runBin } from './ffmpeg.js';

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function detectKind(ext: string): MediaKind | null {
  const lower = ext.toLowerCase();
  if (VIDEO_EXTS.has(lower)) return 'video';
  if (AUDIO_EXTS.has(lower)) return 'audio';
  if (IMAGE_EXTS.has(lower)) return 'image';
  return null;
}

function makeAssetId(fullPath: string): string {
  return 'a_' + crypto.createHash('sha1').update(fullPath.toLowerCase()).digest('hex').slice(0, 10);
}

function collectFiles(rootDir: string): Array<{ fullPath: string; rootDir: string; kind: MediaKind }> {
  const results: Array<{ fullPath: string; rootDir: string; kind: MediaKind }> = [];

  function walk(dir: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const kind = detectKind(path.extname(entry.name));
        if (kind) {
          results.push({ fullPath: full, rootDir, kind });
        }
      }
    }
  }

  walk(rootDir);
  return results;
}

async function ensureThumbnail(assetId: string, fullPath: string, duration: number): Promise<string | undefined> {
  ensureDataDirs();
  const outPath = path.join(THUMBS_DIR, `${assetId}.jpg`);
  if (fs.existsSync(outPath)) {
    return `/api/thumbs/${assetId}.jpg`;
  }
  const seekSec = duration > 1.5 ? Math.min(1.0, duration * 0.2) : 0;
  try {
    const res = await runBin(resolveFfmpegBin(), [
      '-y',
      '-ss',
      String(seekSec.toFixed(2)),
      '-i',
      fullPath,
      '-frames:v',
      '1',
      '-vf',
      'scale=320:-2',
      '-q:v',
      '5',
      outPath,
    ]);
    if (res.code === 0 && fs.existsSync(outPath)) {
      return `/api/thumbs/${assetId}.jpg`;
    }
  } catch {
    // non-fatal
  }
  return undefined;
}

async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let idx = 0;

  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      out[current] = await fn(items[current]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

export async function scanAssetFolders(roots: string[]): Promise<{ assets: AssetItem[]; validRoots: string[]; warnings: string[] }> {
  const validRoots: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const rawFiles: Array<{ fullPath: string; rootDir: string; kind: MediaKind }> = [];

  for (const raw of roots) {
    const trimmed = raw.trim().replace(/^["']|["']$/g, '');
    if (!trimmed) continue;
    const normalized = path.resolve(trimmed);
    if (!fs.existsSync(normalized) || !fs.statSync(normalized).isDirectory()) {
      warnings.push(`目录不存在或不可访问：${trimmed}`);
      continue;
    }
    if (!validRoots.includes(normalized)) {
      validRoots.push(normalized);
      for (const f of collectFiles(normalized)) {
        const key = f.fullPath.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          rawFiles.push(f);
        }
      }
    }
  }

  const scanned = await mapConcurrent(rawFiles, 5, async (item): Promise<AssetItem | null> => {
    try {
      const stat = fs.statSync(item.fullPath);
      const id = makeAssetId(item.fullPath);
      const rel = path.relative(item.rootDir, item.fullPath).replace(/\\/g, '/');
      const relDir = path.dirname(rel);
      const rootLabel = path.basename(item.rootDir);
      const folder = relDir === '.' ? rootLabel : `${rootLabel}/${relDir}`;
      const name = path.basename(item.fullPath);

      let duration = 0;
      let width = 0;
      let height = 0;
      let fps = 30;
      let hasAudio = false;
      let thumbUrl: string | undefined;

      if (item.kind === 'video' || item.kind === 'audio') {
        const info = await probeMedia(item.fullPath);
        duration = info.duration;
        width = info.width;
        height = info.height;
        fps = info.fps;
        hasAudio = info.hasAudio;
        if (item.kind === 'video') {
          thumbUrl = await ensureThumbnail(id, item.fullPath, duration);
        }
      } else {
        const info = await probeMedia(item.fullPath).catch(() => ({ duration: 0, width: 0, height: 0, fps: 0, hasAudio: false }));
        width = info.width;
        height = info.height;
        thumbUrl = `/api/media/${id}`;
      }

      return {
        id,
        name,
        folder,
        relativePath: rel,
        fullPath: item.fullPath,
        kind: item.kind,
        duration,
        width,
        height,
        fps,
        hasAudio,
        sizeBytes: stat.size,
        thumbUrl,
      };
    } catch (err) {
      warnings.push(`跳过损坏或无法解析的文件：${item.fullPath} (${err instanceof Error ? err.message : String(err)})`);
      return null;
    }
  });

  const assets = scanned.filter((x): x is AssetItem => x !== null);
  return { assets, validRoots, warnings };
}

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeInstaller from '@ffprobe-installer/ffprobe';
import { loadSettings } from './config.js';

export function resolveFfmpegBin(): string {
  const settings = loadSettings();
  if (settings.ffmpegPath && fs.existsSync(settings.ffmpegPath)) {
    return settings.ffmpegPath;
  }
  if (typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic)) {
    return ffmpegStatic;
  }
  return 'ffmpeg';
}

export function resolveFfprobeBin(): string {
  const settings = loadSettings();
  if (settings.ffprobePath && fs.existsSync(settings.ffprobePath)) {
    return settings.ffprobePath;
  }
  if (ffprobeInstaller?.path && fs.existsSync(ffprobeInstaller.path)) {
    return ffprobeInstaller.path;
  }
  return 'ffprobe';
}

export function getMediaBinDirs(): string[] {
  const dirs = new Set<string>();
  const ff = resolveFfmpegBin();
  const fp = resolveFfprobeBin();
  if (path.isAbsolute(ff)) dirs.add(path.dirname(ff));
  if (path.isAbsolute(fp)) dirs.add(path.dirname(fp));
  return [...dirs];
}

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function runBin(
  bin: string,
  args: string[],
  opts?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    onStderr?: (chunk: string) => void;
    onStdout?: (chunk: string) => void;
  },
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: opts?.cwd,
      env: opts?.env ?? process.env,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (buf: Buffer) => {
      const s = buf.toString('utf8');
      stdout += s;
      opts?.onStdout?.(s);
    });

    child.stderr.on('data', (buf: Buffer) => {
      const s = buf.toString('utf8');
      stderr += s;
      opts?.onStderr?.(s);
    });

    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

export interface ProbeInfo {
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
}

function parseFrameRate(raw?: string): number {
  if (!raw || raw === '0/0') return 30;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (den > 0 && Number.isFinite(num / den)) {
      return Math.round((num / den) * 100) / 100;
    }
  }
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : 30;
}

export async function probeMedia(filePath: string): Promise<ProbeInfo> {
  const fp = resolveFfprobeBin();
  const res = await runBin(fp, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);

  if (res.code !== 0) {
    throw new Error(`ffprobe failed for ${filePath}: ${res.stderr}`);
  }

  const parsed = JSON.parse(res.stdout || '{}');
  const streams: Array<Record<string, unknown>> = parsed.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const formatDuration = Number(parsed.format?.duration ?? 0);
  const streamDuration = Number(videoStream?.duration ?? audioStream?.duration ?? 0);
  const duration = Number.isFinite(formatDuration) && formatDuration > 0
    ? formatDuration
    : Number.isFinite(streamDuration) && streamDuration > 0
      ? streamDuration
      : 0;

  return {
    duration: Math.round(duration * 1000) / 1000,
    width: Number(videoStream?.width ?? 0),
    height: Number(videoStream?.height ?? 0),
    fps: parseFrameRate(String(videoStream?.avg_frame_rate ?? videoStream?.r_frame_rate ?? '30/1')),
    hasAudio: Boolean(audioStream),
  };
}

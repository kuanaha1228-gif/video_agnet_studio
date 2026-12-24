import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadSettings } from './config.js';
import { runBin } from './ffmpeg.js';

export function isBinAccessible(binPath: string): boolean {
  const trimmed = (binPath || '').trim();
  if (!trimmed) return false;
  if (path.isAbsolute(trimmed)) return fs.existsSync(trimmed);
  return true; // bare command name resolved via system PATH
}

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    return;
  }
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }
  }
}

export function normalizeQoderModel(raw?: string): string {
  const m = (raw || '').trim();
  if (!m || m === 'qoder/dfmodel' || m === 'dfmodel') return 'DeepSeek-Flash';
  if (m === 'qoder/dmodel' || m === 'dmodel') return 'DeepSeek-V4-Pro';
  if (m.includes('/')) return m.split('/').pop() || 'DeepSeek-Flash';
  return m;
}

export async function listQoderModels(): Promise<string[]> {
  const settings = loadSettings();
  const fallback = [
    'DeepSeek-Flash',
    'DeepSeek-V4-Pro',
    'Kimi-K3.1-Pro',
    'Qwen4-Max',
    'GLM-5.4',
    'Auto',
  ];
  if (!isBinAccessible(settings.qoderCliPath)) return fallback;

  try {
    const res = await runBin(settings.qoderCliPath, ['--list-models']);
    if (res.code === 0) {
      const models = res.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && s.toUpperCase() !== 'MODEL' && !s.startsWith('-'));
      if (models.length > 0) return models;
    }
  } catch {
    // ignore
  }
  return fallback;
}

export interface QoderRunOptions {
  prompt: string;
  systemPrompt?: string;
  model?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  tools?: string; // e.g. "" to disable all tools, "Read", or undefined for default
  addDirs?: string[];
  signal?: AbortSignal;
  onThinkingDelta?: (text: string) => void;
  onTextDelta?: (text: string) => void;
  onToolUse?: (name: string, hint: string) => void;
  onInit?: (model: string) => void;
  onStderrLine?: (line: string) => void;
  onSpawn?: (child: ChildProcess) => void;
}

export interface QoderRunResult {
  code: number;
  text: string;
  thinking: string;
  model: string;
}

/**
 * Unified Qoder CLI headless runner using `-o stream-json` for live thinking, tool logs, and clean abort.
 * Sends the prompt via stdin when long to avoid Windows command-line length limits (~32KB).
 */
export function runQoderCli(opts: QoderRunOptions): Promise<QoderRunResult> {
  const settings = loadSettings();
  if (!isBinAccessible(settings.qoderCliPath)) {
    return Promise.reject(new Error(`未找到 Qoder CLI：${settings.qoderCliPath}，请在设置中检查路径`));
  }

  const model = normalizeQoderModel(opts.model || settings.model);
  const args: string[] = [
    '-p',
    '--permission-mode',
    'bypass_permissions',
    '--no-session-persistence',
    '-o',
    'stream-json',
  ];

  if (model && model !== 'Auto') {
    args.push('-m', model);
  }
  if (opts.cwd) {
    args.push('-w', opts.cwd);
  }
  if (typeof opts.tools === 'string') {
    args.push('--tools', opts.tools);
  }
  if (opts.systemPrompt) {
    args.push('--system-prompt', opts.systemPrompt);
  }
  if (opts.addDirs) {
    for (const dir of opts.addDirs) {
      if (dir && fs.existsSync(dir)) {
        args.push('--add-dir', dir);
      }
    }
  }

  // Pass short prompt via CLI arg or long prompt via stdin to stay 100% safe on Windows
  const useStdin = opts.prompt.length > 4000;
  if (!useStdin) {
    args.push('--', opts.prompt);
  }

  return new Promise<QoderRunResult>((resolve, reject) => {
    const child = spawn(settings.qoderCliPath, args, {
      cwd: opts.cwd || process.cwd(),
      env: opts.env ?? process.env,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    opts.onSpawn?.(child);

    if (useStdin) {
      child.stdin.write(opts.prompt, 'utf8');
      child.stdin.end();
    } else {
      child.stdin.end();
    }

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    let stdoutBuf = '';
    let finalText = '';
    let allThinking = '';
    let resolvedModel = model;
    let stderrTail = '';

    const handleLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      try {
        const evt = JSON.parse(trimmed) as Record<string, unknown>;
        const type = String(evt.type || '');
        if (type === 'system' && evt.subtype === 'init') {
          resolvedModel = String(evt.model || model);
          opts.onInit?.(resolvedModel);
        } else if (type === 'assistant') {
          const msg = (evt.message ?? {}) as Record<string, unknown>;
          const content = Array.isArray(msg.content) ? msg.content : [];
          for (const block of content) {
            const b = (block ?? {}) as Record<string, unknown>;
            if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) {
              allThinking += (allThinking ? '\n' : '') + b.thinking;
              opts.onThinkingDelta?.(b.thinking);
            } else if (b.type === 'text' && typeof b.text === 'string' && b.text) {
              finalText += b.text;
              opts.onTextDelta?.(b.text);
            } else if (b.type === 'tool_use') {
              const name = String(b.name || 'Tool');
              const input = (b.input ?? {}) as Record<string, unknown>;
              const hint =
                typeof input.command === 'string'
                  ? input.command.slice(0, 110)
                  : typeof input.file_path === 'string'
                    ? path.basename(input.file_path)
                    : typeof input.path === 'string'
                      ? path.basename(input.path)
                      : '';
              opts.onToolUse?.(name, hint);
            }
          }
        } else if (type === 'result') {
          if (typeof evt.result === 'string' && evt.result && !finalText) {
            finalText = evt.result;
          }
        }
      } catch {
        // ignore non-JSON line
      }
    };

    child.stdout.on('data', (buf: Buffer) => {
      stdoutBuf += buf.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });

    child.stderr.on('data', (buf: Buffer) => {
      const text = buf.toString('utf8');
      stderrTail = (stderrTail + text).slice(-600);
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line) opts.onStderrLine?.(line.slice(0, 240));
      }
    });

    child.on('error', (err) => {
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      if (aborted) {
        const abortErr = new Error('已手动停止本次 Qoder CLI 任务');
        abortErr.name = 'AbortError';
        reject(abortErr);
        return;
      }
      if ((code ?? -1) !== 0 && !finalText) {
        reject(new Error(`Qoder CLI 退出码 ${code}: ${stderrTail || '无错误输出'}`));
        return;
      }
      resolve({
        code: code ?? 0,
        text: finalText.trim(),
        thinking: allThinking.trim(),
        model: resolvedModel,
      });
    });
  });
}

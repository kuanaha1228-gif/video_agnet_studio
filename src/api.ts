import type {
  CutItem,
  ExportJob,
  MotionJob,
  ProjectData,
  ProjectSummary,
  ServerCapabilities,
  ShotItem,
  StudioSettings,
  VoiceOption,
} from '../shared/types';

const TOKEN_KEY = 'kuan_studio_token';

export function getStoredToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

export function withAuthQuery(url?: string | null): string {
  if (!url) return '';
  const token = getStoredToken();
  if (!token) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}token=${encodeURIComponent(token)}`;
}

export class AuthRequiredError extends Error {
  constructor(message = '需要访问口令') {
    super(message);
    this.name = 'AuthRequiredError';
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getStoredToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string>) || {}),
  };
  if (token) headers['x-studio-token'] = token;

  const res = await fetch(url, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data?.requireAuth) {
    throw new AuthRequiredError(data?.error || '需要输入访问口令');
  }
  if (!res.ok) {
    throw new Error(data?.error || `请求失败 (${res.status})`);
  }
  return data as T;
}

export const api = {
  verifyToken: (token: string) =>
    request<{ ok: boolean }>('/api/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),

  getSettings: () =>
    request<{
      capabilities: ServerCapabilities;
      settings: StudioSettings & { hasApiKey?: boolean };
      voices: VoiceOption[];
    }>('/api/settings'),

  saveSettings: (patch: Partial<StudioSettings>) =>
    request<{ settings: StudioSettings }>('/api/settings', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),

  getModels: () => request<{ models: string[] }>('/api/models'),

  listProjects: () => request<{ projects: ProjectSummary[] }>('/api/projects'),

  createProject: (name?: string) =>
    request<{ project: ProjectData; projects: ProjectSummary[] }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),

  deleteProject: (projectId: string) =>
    request<{ projects: ProjectSummary[] }>(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
    }),

  getProject: (projectId: string) =>
    request<{ project: ProjectData }>(`/api/projects/${encodeURIComponent(projectId)}`),

  updateSpec: (projectId: string, patch: { name?: string; width?: number; height?: number; fps?: number }) =>
    request<{ project: ProjectData; projects: ProjectSummary[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/spec`,
      {
        method: 'POST',
        body: JSON.stringify(patch),
      },
    ),

  scanFolders: (projectId: string, folders: string[], replace = false) =>
    request<{ project: ProjectData; warnings: string[]; projects: ProjectSummary[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/assets/scan`,
      {
        method: 'POST',
        body: JSON.stringify({ folders, replace }),
      },
    ),

  analyzeAssets: (projectId: string, force = false) =>
    request<{ project: ProjectData; analyzedCount: number; failedCount: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/assets/analyze`,
      {
        method: 'POST',
        body: JSON.stringify({ force }),
      },
    ),

  // Sequential per-file upload + 40MB chunking for large videos (>70MB) to stay well under Cloudflare's 100MB limit
  uploadAssets: async (
    projectId: string,
    files: File[],
    onProgress?: (percent: number) => void,
  ): Promise<{ project: ProjectData; uploadedCount: number; warnings: string[]; projects: ProjectSummary[] }> => {
    const CHUNK_THRESHOLD = 70 * 1024 * 1024;
    const CHUNK_SIZE = 40 * 1024 * 1024;
    const totalBytes = Math.max(1, files.reduce((sum, f) => sum + f.size, 0));
    let uploadedBytes = 0;
    let totalAccepted = 0;
    const allWarnings: string[] = [];
    let lastResult: { project: ProjectData; projects: ProjectSummary[] } | null = null;

    const sendXhr = <T,>(url: string, form: FormData, onLoaded?: (bytes: number) => void): Promise<T> =>
      new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url);
        const token = getStoredToken();
        if (token) xhr.setRequestHeader('x-studio-token', token);
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable && onLoaded) onLoaded(ev.loaded);
        };
        xhr.onload = () => {
          try {
            const data = JSON.parse(xhr.responseText || '{}');
            if (xhr.status === 401 && data?.requireAuth) {
              reject(new AuthRequiredError(data?.error));
              return;
            }
            if (xhr.status >= 200 && xhr.status < 300) resolve(data as T);
            else reject(new Error(data?.error || `上传失败 (${xhr.status})`));
          } catch {
            reject(new Error(`上传响应解析失败 (${xhr.status})`));
          }
        };
        xhr.onerror = () => reject(new Error('上传连接中断，请检查网络或文件大小限制'));
        xhr.send(form);
      });

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const isLast = i === files.length - 1;
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;

      if (file.size <= CHUNK_THRESHOLD) {
        const form = new FormData();
        form.append('files', file, file.name);
        form.append('relativePaths', JSON.stringify([rel]));
        if (!isLast) form.append('skipScan', 'true');

        const res = await sendXhr<{
          project: ProjectData;
          uploadedCount: number;
          warnings: string[];
          projects: ProjectSummary[];
        }>(`/api/projects/${encodeURIComponent(projectId)}/assets/upload`, form, (loaded) => {
          onProgress?.(Math.min(99, Math.round(((uploadedBytes + loaded) / totalBytes) * 100)));
        });
        uploadedBytes += file.size;
        totalAccepted += res.uploadedCount || 0;
        if (res.warnings?.length) allWarnings.push(...res.warnings);
        lastResult = { project: res.project, projects: res.projects };
      } else {
        const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
        const uploadId = `up_${Date.now().toString(36)}_${i}`;
        for (let c = 0; c < totalChunks; c++) {
          const start = c * CHUNK_SIZE;
          const end = Math.min(file.size, start + CHUNK_SIZE);
          const slice = file.slice(start, end);
          const isLastChunk = c === totalChunks - 1;

          const form = new FormData();
          form.append('chunk', slice, file.name);
          form.append('uploadId', uploadId);
          form.append('chunkIndex', String(c));
          form.append('totalChunks', String(totalChunks));
          form.append('relativePath', rel);
          if (!isLast) form.append('skipScan', 'true');

          const res = await sendXhr<{
            completed: boolean;
            project?: ProjectData;
            projects?: ProjectSummary[];
            warnings?: string[];
          }>(`/api/projects/${encodeURIComponent(projectId)}/assets/upload-chunk`, form, (loaded) => {
            onProgress?.(Math.min(99, Math.round(((uploadedBytes + start + loaded) / totalBytes) * 100)));
          });

          if (isLastChunk && res.project && res.projects) {
            totalAccepted += 1;
            if (res.warnings?.length) allWarnings.push(...res.warnings);
            lastResult = { project: res.project, projects: res.projects };
          }
        }
        uploadedBytes += file.size;
      }
      onProgress?.(Math.min(100, Math.round((uploadedBytes / totalBytes) * 100)));
    }

    if (!lastResult) {
      const [projRes, listRes] = await Promise.all([api.getProject(projectId), api.listProjects()]);
      lastResult = { project: projRes.project, projects: listRes.projects };
    }

    return {
      project: lastResult.project,
      projects: lastResult.projects,
      uploadedCount: totalAccepted,
      warnings: allWarnings,
    };
  },

  planStoryboard: (
    projectId: string,
    params: { prompt: string; enableMotionSkill: boolean; enableSoundStudio: boolean; cutId: string },
  ) =>
    request<{ project: ProjectData; reply: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/storyboard/plan`,
      {
        method: 'POST',
        body: JSON.stringify(params),
      },
    ),

  planStoryboardStream: async (
    projectId: string,
    params: { prompt: string; enableMotionSkill: boolean; enableSoundStudio: boolean; cutId: string },
    handlers: {
      onStatus?: (text: string) => void;
      onReasoning?: (delta: string) => void;
      onDone?: (data: { project: ProjectData; reply: string; reasoning?: string }) => void;
    },
    signal?: AbortSignal,
  ): Promise<void> => {
    const token = getStoredToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['x-studio-token'] = token;

    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/storyboard/plan-stream`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
        signal,
      },
    );

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 && data?.requireAuth) {
        throw new AuthRequiredError(data?.error);
      }
      throw new Error(data?.error || `请求失败 (${res.status})`);
    }

    const reader = res.body?.getReader();
    if (!reader) throw new Error('浏览器不支持流式读取');

    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIdx = buffer.indexOf('\n\n');
      while (sepIdx !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        sepIdx = buffer.indexOf('\n\n');

        let eventName = 'message';
        let dataStr = '';
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
        }
        if (!dataStr) continue;
        const payload = JSON.parse(dataStr);
        if (eventName === 'status') handlers.onStatus?.(payload.text || '');
        else if (eventName === 'reasoning') handlers.onReasoning?.(payload.delta || '');
        else if (eventName === 'done') handlers.onDone?.(payload);
        else if (eventName === 'error') throw new Error(payload.error || '生成失败');
      }
    }
  },

  updateCut: (projectId: string, cutId: string, patch: Partial<CutItem>) =>
    request<{ project: ProjectData }>(
      `/api/projects/${encodeURIComponent(projectId)}/cut/${encodeURIComponent(cutId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(patch),
      },
    ),

  createCut: (projectId: string, params: { name?: string; cloneFromCutId?: string }) =>
    request<{ project: ProjectData; cut: CutItem }>(`/api/projects/${encodeURIComponent(projectId)}/cut`, {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  generateCut: (projectId: string, cutId: string, enableMotionSkill: boolean, enableSoundStudio: boolean) =>
    request<{ project: ProjectData; wholeMotionJobId: string | null }>(
      `/api/projects/${encodeURIComponent(projectId)}/cut/${encodeURIComponent(cutId)}/generate`,
      {
        method: 'POST',
        body: JSON.stringify({ enableMotionSkill, enableSoundStudio }),
      },
    ),

  resynthShot: (projectId: string, cutId: string, shotId: string, patch: Partial<ShotItem>) =>
    request<{ project: ProjectData }>(
      `/api/projects/${encodeURIComponent(projectId)}/cut/${encodeURIComponent(cutId)}/shot/${encodeURIComponent(shotId)}/resynth`,
      {
        method: 'POST',
        body: JSON.stringify(patch),
      },
    ),

  getMotionJob: (jobId: string) => request<{ job: MotionJob }>(`/api/motion/${encodeURIComponent(jobId)}`),

  cancelMotionJob: (projectId: string, jobId: string) =>
    request<{ ok: boolean; project: ProjectData }>(
      `/api/projects/${encodeURIComponent(projectId)}/motion/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST' },
    ),

  startExport: (projectId: string, cutId: string, burnSubtitles: boolean) =>
    request<{ job: ExportJob }>(
      `/api/projects/${encodeURIComponent(projectId)}/cut/${encodeURIComponent(cutId)}/export`,
      {
        method: 'POST',
        body: JSON.stringify({ burnSubtitles }),
      },
    ),

  getExportJob: (jobId: string) => request<{ job: ExportJob }>(`/api/export/${encodeURIComponent(jobId)}`),
};

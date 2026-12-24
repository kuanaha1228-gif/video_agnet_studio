import { useEffect, useId, useRef, useState } from 'react';
import { RefreshCw, Save, X } from 'lucide-react';
import type { StudioSettings, VoiceOption } from '../../shared/types';
import { api } from '../api';

interface SettingsModalProps {
  open: boolean;
  locked: boolean;
  settings: StudioSettings;
  voices: VoiceOption[];
  onClose: () => void;
  onSaved: (next: StudioSettings) => void;
}

export function SettingsModal({ open, locked, settings, voices, onClose, onSaved }: SettingsModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [form, setForm] = useState<StudioSettings>(settings);
  const [models, setModels] = useState<string[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setForm(settings);
  }, [settings]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      void fetchModels();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fallback for browsers without native closedby support
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    const onClick = (event: MouseEvent) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) dialog.close();
    };
    dialog.addEventListener('click', onClick);
    return () => dialog.removeEventListener('click', onClick);
  }, []);

  async function fetchModels() {
    setLoadingModels(true);
    try {
      const res = await api.getModels();
      setModels(res.models);
    } catch {
      // ignore
    } finally {
      setLoadingModels(false);
    }
  }

  async function handleSave() {
    setSaving(true);
    try {
      const res = await api.saveSettings(form);
      onSaved(res.settings);
      dialogRef.current?.close();
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="studio-dialog"
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby={titleId}
      onClose={onClose}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <strong id={titleId}>工作台与 Qoder CLI 配置</strong>
          <button type="button" className="btn btn-icon" onClick={() => dialogRef.current?.close()} aria-label="关闭">
            <X size={15} />
          </button>
        </div>

        <div className="dialog-body scroller">
          {locked && (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: 8,
                background: 'var(--accent-amber-soft)',
                border: '1px solid rgba(245, 158, 11, 0.35)',
                color: '#fbbf24',
                fontSize: 12,
              }}
            >
              公网安全锁定模式已开启（LOCK_SETTINGS=true）：Qoder CLI、模型与服务端路径由服务器环境变量统一托管。
            </div>
          )}

          <div className="form-field">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label className="form-label">Qoder CLI 模型（直接通过 qodercli -m 调用，无需 Magpie）</label>
              <button type="button" className="btn btn-sm" onClick={fetchModels} disabled={loadingModels}>
                <RefreshCw size={12} /> {loadingModels ? '拉取中...' : '刷新 Qoder 模型'}
              </button>
            </div>
            <input
              className="input-dark mono"
              list="qoder-model-list"
              value={form.model}
              onChange={(e) => setForm({ ...form, model: e.target.value })}
              placeholder="DeepSeek-Flash"
            />
            <datalist id="qoder-model-list">
              {models.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 120px', gap: 10 }}>
            <div className="form-field">
              <label className="form-label">默认旁白音色（edge-tts）</label>
              <select
                className="input-dark"
                value={form.defaultVoice}
                onChange={(e) => setForm({ ...form, defaultVoice: e.target.value })}
              >
                {voices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <label className="form-label">默认语速</label>
              <select
                className="input-dark"
                value={form.defaultRate}
                onChange={(e) => setForm({ ...form, defaultRate: e.target.value })}
              >
                <option value="-10%">-10% 舒缓</option>
                <option value="-5%">-5% 稳重</option>
                <option value="+0%">+0% 标准</option>
                <option value="+8%">+8% 紧凑</option>
                <option value="+15%">+15% 快节奏</option>
              </select>
            </div>
          </div>

          <div className="form-field">
            <label className="form-label">Qoder CLI 路径（勾选动画 Skill 时使用）</label>
            <input
              className="input-dark mono"
              value={form.qoderCliPath}
              onChange={(e) => setForm({ ...form, qoderCliPath: e.target.value })}
            />
          </div>

          <div className="form-field">
            <label className="form-label">motion-showreel Skill 目录</label>
            <input
              className="input-dark mono"
              value={form.motionSkillPath}
              onChange={(e) => setForm({ ...form, motionSkillPath: e.target.value })}
            />
          </div>

          <div className="form-field">
            <label className="form-label">sound-studio 音频 Skill 目录（Tier 1 Python 自动探测）</label>
            <input
              className="input-dark mono"
              value={form.soundStudioSkillPath}
              onChange={(e) => setForm({ ...form, soundStudioSkillPath: e.target.value })}
            />
          </div>
        </div>

        <div className="dialog-footer">
          <button type="button" className="btn" onClick={() => dialogRef.current?.close()}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={handleSave} disabled={saving || locked}>
            <Save size={14} /> {locked ? '服务端已锁定' : saving ? '保存中...' : '保存配置'}
          </button>
        </div>
      </div>
    </dialog>
  );
}

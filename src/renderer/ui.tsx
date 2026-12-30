import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { AlertCircle, Check, Database, Info, Network, Plus, X, Zap, type LucideIcon } from 'lucide-react';
import type { ConnectionSummary, DesktopBridge, Tool } from '../shared/contracts';

declare global {
  interface Window { desktop?: DesktopBridge }
}

export const toolIcons: Record<Tool, LucideIcon> = {
  postgres: Database, redis: Zap, kafka: Network,
};

export const toolLabels: Record<Tool, string> = {
  postgres: 'PostgreSQL', redis: 'Redis', kafka: 'Kafka',
};

export const toolDescriptions: Record<Tool, string> = {
  postgres: '浏览数据库对象、运行 SQL 并检查执行计划。',
  redis: '搜索键、编辑数据并管理过期时间。',
  kafka: '浏览 Topic，按时间或 Offset 查看消息和消费积压。',
};

export const environments = { development: '开发', test: '测试', production: '生产' } as const;

export function isMacPlatform(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.platform) {
    return document.documentElement.dataset.platform === 'darwin';
  }
  return typeof navigator !== 'undefined' && navigator.platform.includes('Mac');
}

export function formatShortcut(keys: string[]): string {
  const mac = isMacPlatform();
  return keys.map(key => {
    const lower = key.toLowerCase();
    if (lower === 'mod') return mac ? '⌘' : 'Ctrl';
    if (lower === 'shift') return mac ? '⇧' : 'Shift';
    if (lower === 'alt') return mac ? '⌥' : 'Alt';
    if (lower === 'ctrl') return mac ? '⌃' : 'Ctrl';
    if (lower === 'enter') return mac ? '↵' : 'Enter';
    return key;
  }).join(mac ? ' ' : '+');
}

export function Kbd({ keys, className }: { keys: string[]; className?: string }) {
  const mac = isMacPlatform();
  const formatted = keys.map(key => {
    const lower = key.toLowerCase();
    if (lower === 'mod') return mac ? '⌘' : 'Ctrl';
    if (lower === 'shift') return mac ? '⇧' : 'Shift';
    if (lower === 'alt') return mac ? '⌥' : 'Alt';
    if (lower === 'ctrl') return mac ? '⌃' : 'Ctrl';
    if (lower === 'enter') return mac ? '↵' : 'Enter';
    return key;
  });
  return (
    <span className={className ? `kbd-group ${className}` : 'kbd-group'} aria-hidden="true">
      {formatted.map((label, idx) => <kbd key={idx}>{label}</kbd>)}
    </span>
  );
}

export function bridge(): DesktopBridge {
  if (!window.desktop) throw new Error('请在 DevTools 桌面应用中打开工作台。');
  return window.desktop;
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请重试。';
}

export function json(value: unknown) {
  return JSON.stringify(value, null, 2) ?? '';
}

export function cell(value: unknown) {
  if (value === null) return 'NULL';
  if (typeof value === 'object') return JSON.stringify(value) ?? '';
  return String(value ?? '');
}

export function Button({ children, kind, size, className, ...props }: ComponentProps<'button'> & { kind?: 'primary' | 'danger' | 'ghost'; size?: 'sm' }) {
  return (
    <button
      type="button"
      className={['button', kind, size, className].filter(Boolean).join(' ')}
      {...props}
    >
      {children}
    </button>
  );
}

export function IconButton({ icon: Icon, label, className, size = 15, ...props }: Omit<ComponentProps<'button'>, 'children'> & { icon: LucideIcon; label: string; size?: number }) {
  return (
    <button
      type="button"
      className={className ? `icon-button ${className}` : 'icon-button'}
      aria-label={label}
      title={label}
      {...props}
    >
      <Icon size={size} strokeWidth={1.65} />
    </button>
  );
}

export function Field({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return <label className={wide ? 'field wide' : 'field'}><span>{label}</span>{children}</label>;
}

export function CheckBox({ children, ...props }: Omit<ComponentProps<'input'>, 'children' | 'type'> & { children: ReactNode }) {
  return <label className="checkbox"><input type="checkbox" className="input" {...props} />{children}</label>;
}

export function Notice({ kind, children, inline = false }: { kind?: 'error' | 'warning' | 'success'; children: ReactNode; inline?: boolean }) {
  return (
    <div className={['notice', kind, inline && 'inline'].filter(Boolean).join(' ')} role={kind === 'error' ? 'alert' : 'status'}>
      {kind === 'error' && <AlertCircle size={14} aria-hidden />}
      {kind === 'success' && <Check size={14} aria-hidden />}
      {children}
    </div>
  );
}

/* Global lightweight toast notification bus */
type ToastKind = 'success' | 'error' | 'info';
export interface ToastItem {
  id: string;
  kind: ToastKind;
  text: string;
  action?: { label: string; onClick: () => void };
}
type ToastListener = (items: ToastItem[]) => void;

const toastState: { items: ToastItem[]; listeners: Set<ToastListener> } = {
  items: [],
  listeners: new Set(),
};

function emitToast() {
  for (const listener of toastState.listeners) listener([...toastState.items]);
}

export function dismissToast(id: string) {
  toastState.items = toastState.items.filter(item => item.id !== id);
  emitToast();
}

export function pushToast(kind: ToastKind, text: string, action?: ToastItem['action'], durationMs = kind === 'error' ? 5000 : 2800) {
  const id = crypto.randomUUID();
  toastState.items = [...toastState.items.slice(-3), { id, kind, text, action }];
  emitToast();
  if (durationMs > 0) {
    window.setTimeout(() => dismissToast(id), durationMs);
  }
  return id;
}

export const toast = {
  success: (text: string, action?: ToastItem['action']) => pushToast('success', text, action),
  error: (text: string, action?: ToastItem['action']) => pushToast('error', text, action),
  info: (text: string, action?: ToastItem['action']) => pushToast('info', text, action),
};

type ClipboardSource = string | ((requestId: string) => Promise<string>);
let clipboardVersion = 0;

// A native copy or cut also supersedes a pending DDL lookup.
if (typeof window !== 'undefined') {
  const supersede = () => { clipboardVersion++; };
  window.addEventListener('copy', supersede, true);
  window.addEventListener('cut', supersede, true);
}

export async function writeClipboard(source: ClipboardSource) {
  const version = ++clipboardVersion;
  try {
    const text = typeof source === 'string' ? source : await source(crypto.randomUUID());
    if (version !== clipboardVersion) return false;
    await bridge().writeClipboard(text);
    return version === clipboardVersion;
  } catch (reason) {
    if (version !== clipboardVersion) return false;
    throw reason;
  }
}

export function copyText(source: ClipboardSource, success: string) {
  void writeClipboard(source).then(
    copied => { if (copied) toast.success(success); },
    reason => toast.error(errorMessage(reason)),
  );
}

export function ToastViewport() {
  const [items, setItems] = useState<ToastItem[]>(toastState.items);

  useEffect(() => {
    toastState.listeners.add(setItems);
    return () => { toastState.listeners.delete(setItems); };
  }, []);

  if (!items.length) return null;

  return (
    <div className="toast-viewport" role="region" aria-label="系统提示">
      {items.map(item => (
        <div key={item.id} className={`toast toast-${item.kind}`} role={item.kind === 'error' ? 'alert' : 'status'}>
          {item.kind === 'success' && <Check size={14} className="toast-icon" aria-hidden />}
          {item.kind === 'error' && <AlertCircle size={14} className="toast-icon" aria-hidden />}
          {item.kind === 'info' && <Info size={14} className="toast-icon" aria-hidden />}
          <span className="toast-text">{item.text}</span>
          {item.action && (
            <button type="button" className="toast-action" onClick={() => { item.action!.onClick(); dismissToast(item.id); }}>
              {item.action.label}
            </button>
          )}
          <button type="button" className="toast-close" aria-label="关闭提示" onClick={() => dismissToast(item.id)}>
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function Skeleton({ rows = 4, compact = false }: { rows?: number; compact?: boolean }) {
  const widths = ['62%', '84%', '73%', '55%', '91%', '68%'];
  return (
    <div className={compact ? 'skeleton-stack compact' : 'skeleton-stack'} aria-hidden="true">
      {Array.from({ length: rows }, (_, idx) => (
        <div key={idx} className="skeleton-line" style={{ width: widths[idx % widths.length] }} />
      ))}
    </div>
  );
}

export function Empty({ tool, onNew, recentConnections = [], onOpenConnection, onOpenPalette }: {
  tool: Tool;
  onNew: () => void;
  recentConnections?: ConnectionSummary[];
  onOpenConnection?: (summary: ConnectionSummary) => void;
  onOpenPalette?: () => void;
}) {
  const Icon = toolIcons[tool];
  return (
    <div className="workspace-empty">
      <div className="empty-panel">
        <div className="empty-header">
          <Icon size={18} strokeWidth={1.6} className="empty-tool-icon" />
          <h1>{toolLabels[tool]}</h1>
        </div>
        <p className="empty-desc">{toolDescriptions[tool]}</p>

        {recentConnections.length > 0 && onOpenConnection && (
          <div className="empty-recent">
            <div className="empty-section-label">最近使用</div>
            <ul className="empty-recent-list">
              {recentConnections.map(item => (
                <li key={item.id}>
                  <button type="button" onClick={() => onOpenConnection(item)}>
                    <span className="empty-conn-name">{item.name}</span>
                    <span className="empty-conn-meta">{item.host}:{item.port}</span>
                    {item.environment === 'production' && <span className="production-pill">生产</span>}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="empty-shortcuts">
          <div className="empty-shortcut-row">
            <span>新建连接</span>
            <Kbd keys={['mod', 'N']} />
          </div>
          {onOpenPalette && (
            <div className="empty-shortcut-row">
              <span>命令面板 / 快速跳转</span>
              <Kbd keys={['mod', 'K']} />
            </div>
          )}
          <div className="empty-shortcut-row">
            <span>关闭当前标签</span>
            <Kbd keys={['mod', 'W']} />
          </div>
        </div>

        <div className="controls empty-actions">
          <Button kind="primary" onClick={onNew}><Plus size={14} />新建连接</Button>
          {onOpenPalette && <Button onClick={onOpenPalette}>打开命令面板</Button>}
        </div>
      </div>
    </div>
  );
}

export function Confirm({ title, text, code, confirmLabel, onConfirm, onCancel, alternative }: {
  title: string; text: string; code?: string; confirmLabel: string; onConfirm: () => void; onCancel: () => void;
  alternative?: { label: string; action: () => void };
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return (
    <dialog className="dialog" ref={dialog} aria-labelledby="confirm-heading" onCancel={(event) => { event.preventDefault(); onCancel(); }}>
      <h2 id="confirm-heading">{title}</h2>
      <p>{text}</p>
      {code && <pre className="code-block compact" style={{ marginBottom: 14 }}>{code}</pre>}
      <div className="controls">
        <Button autoFocus onClick={onCancel}>取消</Button>
        {alternative && <Button onClick={alternative.action}>{alternative.label}</Button>}
        <Button kind="danger" onClick={onConfirm}>{confirmLabel}</Button>
      </div>
    </dialog>
  );
}

export function Table({ headers, rows, selected, onSelect, empty = '没有匹配的数据。' }: {
  headers: string[]; rows: unknown[][]; selected?: number; onSelect?: (index: number) => void; empty?: string;
}) {
  if (rows.length === 0) return <p className="placeholder">{empty}</p>;
  return (
    <table className="data-table">
      <thead>
        <tr>{headers.map((header, index) => <th key={index} scope="col">{header}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((row, rowIndex) => (
          <tr key={rowIndex} className={selected === rowIndex ? 'selected' : undefined} onClick={onSelect ? () => onSelect(rowIndex) : undefined}>
            {row.map((value, column) => (
              <td key={column} title={cell(value)} className={value === null ? 'null' : undefined}>
                {column === 0 && onSelect ? (
                  <button
                    type="button"
                    aria-label={`选择第 ${rowIndex + 1} 行 ${cell(value)}`}
                    aria-pressed={selected === rowIndex}
                    onClick={(event) => { event.stopPropagation(); onSelect(rowIndex); }}
                  >
                    {cell(value)}
                  </button>
                ) : cell(value)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function StatusMessage({ text, onDismiss }: { text: string; onDismiss: () => void }) {
  return (
    <div className="banner">
      <Notice kind="error" inline>{text}</Notice>
      <IconButton icon={X} label="关闭消息" onClick={onDismiss} />
    </div>
  );
}

export function useRequest() {
  const active = useRef<string | null>(null);
  const mounted = useRef(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => () => {
    mounted.current = false;
    if (active.current && window.desktop) void window.desktop.cancel(active.current).catch(() => undefined);
  }, []);

  async function execute<T>(run: (requestId: string) => Promise<T>, done?: (value: T) => void) {
    if (active.current) return;
    const id = crypto.randomUUID();
    active.current = id;
    setPending(true);
    setError('');
    try {
      const value = await run(id);
      if (mounted.current && active.current === id) done?.(value);
    } catch (reason) {
      if (mounted.current && active.current === id) setError(errorMessage(reason));
    } finally {
      if (active.current === id) {
        active.current = null;
        if (mounted.current) setPending(false);
      }
    }
  }

  async function cancel() {
    if (!active.current) return;
    try { await bridge().cancel(active.current); }
    catch (reason) { if (mounted.current) setError(errorMessage(reason)); }
  }

  return { pending, error, setError, execute, cancel };
}

export function runAction<T>(sessionId: string, action: string, input: Record<string, unknown>, requestId: string) {
  return bridge().run(sessionId, action, input, requestId) as Promise<T>;
}

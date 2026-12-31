import { useEffect, useRef, useState } from 'react';
import { Download, FileUp, RefreshCw, Settings, Trash2, X } from 'lucide-react';
import { maintenance, type DownloadProgress, type UpdateCheck } from './tauri-bridge';
import { Button, errorMessage, IconButton, isMacPlatform } from './ui';
import { MigrationPanel } from './MigrationPanel';

const preference = 'devtools.updates.checkOnStart';
type Task = 'check' | 'download' | 'install' | 'uninstall';

export function AppMaintenance({ canExit, canImport }: { canExit: () => boolean; canImport: () => boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [info, setInfo] = useState<Awaited<ReturnType<typeof maintenance.info>>>();
  const [auto, setAuto] = useState(() => {
    try { return localStorage.getItem(preference) === 'true'; } catch { return false; }
  });
  const [check, setCheck] = useState<UpdateCheck>();
  const [ready, setReady] = useState(false);
  const [progress, setProgress] = useState<DownloadProgress>();
  const [task, setTask] = useState<Task>();
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [importing, setImporting] = useState(false);
  const edition = info?.preview ? '测试版' : '应用';
  const channel = info?.preview ? '测试' : '正式';
  const available = check?.state === 'available' ? check : undefined;
  const exiting = importing || task === 'install' || task === 'uninstall';
  const mac = isMacPlatform();

  async function run(action: Task) {
    if (task) return;
    setError('');
    if ((action === 'install' || action === 'uninstall') && !canExit()) {
      setError('请先关闭连接编辑页、保存修改并处理未提交的事务，等待当前操作完成。');
      return;
    }
    setTask(action);
    try {
      if (action === 'check') {
        setReady(false);
        setCheck(undefined);
        setCheck(await maintenance.check());
      } else if (action === 'download' && available) {
        setProgress(undefined);
        await maintenance.download(available.version, setProgress);
        setReady(true);
      } else if (action === 'install' && available && ready) {
        await maintenance.install(available.version);
      } else if (action === 'uninstall') {
        await maintenance.uninstall();
        setConfirm(false);
      }
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setTask(undefined);
    }
  }

  useEffect(() => {
    void maintenance.info().then(setInfo, reason => setError(errorMessage(reason)));
    // Only check after an opt-in on a previous launch. Opening the dialog first
    // gives the user control and prevents a late check overwriting a download.
    if (!auto) return;
    const timer = window.setTimeout(() => {
      if (dialog.current && !dialog.current.open && !dialog.current.hasAttribute('data-visited')) void run('check');
    }, 5000);
    return () => window.clearTimeout(timer);
  }, []);

  const title = available ? '发现新版本 ' + available.version : '应用设置';
  const status = task === 'check' ? '正在检查更新…'
    : task === 'download' ? '正在下载并验证更新…' + (progress ? ' ' + (progress.received / 1048576).toFixed(1) + ' MiB' : '')
    : task === 'install' ? '正在安装，请勿关闭应用…'
    : ready ? '更新包已验证。安装将断开所有连接并重启应用，请先保存工作。'
    : available ? '可更新至 ' + available.version
    : check?.state === 'current' ? '已是最新版本。'
    : check?.state === 'unpublished' ? '暂未找到' + channel + '通道的更新清单。'
    : '从 GitHub 检查' + channel + '版更新，安装前会验证签名。';

  return (
    <>
      <button type="button" className="rail-item maintenance-trigger" title={title} aria-label="应用设置"
        aria-haspopup="dialog" onClick={() => {
          setConfirm(false);
          dialog.current?.setAttribute('data-visited', '');
          dialog.current?.showModal();
        }}>
        <Settings size={17} strokeWidth={1.65} />
        {available && <span aria-label={title} />}
      </button>
      <dialog ref={dialog} className="dialog maintenance" aria-labelledby="maintenance-heading"
        onClose={() => setMigrating(false)} onCancel={event => { if (exiting) event.preventDefault(); }}>
        <header>
          <h2 id="maintenance-heading">应用设置</h2>
          <IconButton icon={X} label="关闭应用设置" disabled={exiting} onClick={() => dialog.current?.close()} />
        </header>
        <div className="maintenance-version">{info?.productName ?? 'DevTools Workbench'}
          {info && <span>v{info.version} · {mac ? info.arch === 'aarch64' ? 'Apple Silicon' : 'Intel Mac' : 'Windows x64'}</span>}
        </div>
        {migrating ? (
          <MigrationPanel canImport={() => canImport() && canExit()} busy={importing}
            setBusy={setImporting} back={() => setMigrating(false)} />
        ) : confirm ? (
          <>
            <h3>退出并卸载{edition}？</h3>
            <p>将断开连接并启动 Windows 卸载向导。若要保留连接和已保存的查询，请勿勾选删除应用数据。</p>
            <div className="controls">
              <Button disabled={!!task} onClick={() => { setError(''); setConfirm(false); }}>取消</Button>
              <Button kind="danger" disabled={!!task} onClick={() => void run('uninstall')}>退出并启动卸载向导</Button>
            </div>
          </>
        ) : (
          <>
            <h3>软件更新</h3>
            <p role="status">{status}</p>
            {task === 'download' && <progress aria-label="更新下载进度" max={progress?.total || 1}
              value={progress?.total ? progress.received : undefined} />}
            {available?.notes && <div className="maintenance-notes">{available.notes}</div>}
            <div className="maintenance-row">
              <label><input type="checkbox" checked={auto} onChange={event => {
                try {
                  localStorage.setItem(preference, String(event.target.checked));
                  setAuto(event.target.checked);
                } catch { setError('无法保存启动检查偏好。'); }
              }} />启动时检查更新</label>
              <Button size="sm" disabled={!!task} onClick={() => void run('check')}>
                <RefreshCw size={13} />检查更新
              </Button>
            </div>
            {available && <div className="controls">
              <Button disabled={!!task} kind="primary" onClick={() => void run(ready ? 'install' : 'download')}>
                <Download size={14} />{ready ? '安装并重启' : '下载更新'}
              </Button>
            </div>}
            <section>
              <div className="maintenance-row">
                <h3>旧版数据迁移</h3>
                <Button size="sm" disabled={!!task} onClick={() => { setError(''); setMigrating(true); }}>
                  <FileUp size={13} />从 Electron 导入…
                </Button>
              </div>
              <p>导入连接及凭据、收藏 SQL、草稿、历史、主题和布局。</p>
            </section>
            <section>
              <div className="maintenance-row">
                <h3>卸载应用</h3>
                <Button size="sm" disabled={!!task} onClick={() => {
                  if (mac) void run('uninstall');
                  else { setError(''); setConfirm(true); }
                }}><Trash2 size={13} />卸载{edition}…</Button>
              </div>
              <p>{mac ? '在系统确认后移入废纸篓，或在 Finder 中定位应用。' : '使用 Windows 卸载向导移除应用。'}默认保留连接和已保存的查询。</p>
            </section>
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </dialog>
    </>
  );
}

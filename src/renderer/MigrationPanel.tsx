import { useEffect, useState } from 'react';
import { FileUp } from 'lucide-react';
import { maintenance, type MigrationPreview } from './tauri-bridge';
import { commitStorage, storagePlan, type StoragePlan } from './migration-store';
import { Button, errorMessage } from './ui';

type Preview = Pick<MigrationPreview, 'token' | 'summary'> & { plan: StoragePlan };

export function MigrationPanel({ canImport, busy, setBusy, back }: {
  canImport: () => boolean; busy: boolean; setBusy: (busy: boolean) => void; back: () => void;
}) {
  const [password, setPassword] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [sql, setSql] = useState(true);
  const [preferences, setPreferences] = useState(false);
  const [error, setError] = useState('');
  const summary = preview?.summary;
  useEffect(() => () => {
    if (preview) void maintenance.discardMigration(preview.token).catch(() => {});
  }, [preview]);

  async function inspect() {
    if (!canImport()) return setError('请先保存工作、断开连接并关闭所有标签页。');
    setError('');
    setBusy(true);
    try {
      const data = await maintenance.inspectMigration(password);
      if (!data) return;
      try {
        setPreview({ token: data.token, summary: data.summary, plan: storagePlan(data, localStorage) });
        setPreferences(data.empty);
      } catch (reason) {
        await maintenance.discardMigration(data.token);
        throw reason;
      }
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPassword('');
      setBusy(false);
    }
  }

  async function commit() {
    if (!preview) return;
    if (!canImport()) return setError('请先保存工作、断开连接并关闭所有标签页。');
    setBusy(true);
    setError('');
    try {
      const entries = [...(sql ? preview.plan.sql : []), ...(preferences ? preview.plan.preferences : [])];
      await commitStorage(localStorage, entries, () => maintenance.commitMigration(preview.token));
      window.location.reload();
    } catch (reason) {
      setError(errorMessage(reason));
      setPreview(undefined);
      setBusy(false);
    }
  }

  return <>
    <h3>从 Electron 旧版迁移</h3>
    {preview && summary ? (
      <>
        <p role="status">将新增 {summary.profiles} 个连接和 {summary.queries} 条收藏 SQL。已有的 {summary.skippedProfiles} 个连接和 {summary.skippedQueries} 条收藏将跳过。</p>
        {summary.orphanedQueries > 0 && <p>旧版已删除连接的 {summary.orphanedQueries} 条收藏无法关联，将跳过。</p>}
        {preview.plan.skipped > 0 && <p>将跳过 {preview.plan.skipped} 项已存在、格式异常或缺少关联的本地数据。</p>}
        {!!preview.plan.sql.length && <label className="migration-choice"><input type="checkbox" checked={sql}
          onChange={event => setSql(event.target.checked)} />导入 {preview.plan.sql.length} 组草稿和历史，保留已有记录</label>}
        {!!preview.plan.preferences.length && <label className="migration-choice"><input type="checkbox" checked={preferences}
          onChange={event => setPreferences(event.target.checked)} />使用旧版的主题和布局替换当前设置</label>}
        <p>确认后将刷新工作区。旧版文件保留，预览 5 分钟内有效。</p>
        <div className="controls">
          <Button disabled={busy} onClick={back}>取消</Button>
          <Button kind="primary" disabled={busy} onClick={() => void commit()}>{busy ? '正在导入…' : '确认导入并刷新'}</Button>
        </div>
      </>
    ) : (
      <>
        <p>先退出旧版，在原电脑和原系统账户下运行「旧版迁移助手」，导出加密的 .dtmigration 文件。</p>
        <p>输入导出时设置的口令，再选择文件。预览不会写入数据。</p>
        <input type="password" className="input" aria-label="迁移口令" placeholder="迁移口令" autoComplete="off"
          disabled={busy} maxLength={256} value={password} onChange={event => setPassword(event.target.value)} />
        <div className="controls">
          <Button disabled={busy} onClick={back}>返回</Button>
          <Button kind="primary" disabled={busy || !password} onClick={() => void inspect()}>
            <FileUp size={14} />{busy ? '正在读取…' : '选择文件并预览'}
          </Button>
        </div>
      </>
    )}
    {error && <p role="alert">{error}</p>}
  </>;
}

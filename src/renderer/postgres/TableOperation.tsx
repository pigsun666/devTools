import { useEffect, useState } from 'react';
import { Button, Confirm, Field, Notice, runAction, useRequest } from '../ui';
import type { DbObject } from './types';

export type TableOperationName = 'rename' | 'duplicate' | 'delete' | 'truncate' | 'drop';
const labels: Record<TableOperationName, string> = {
  rename: '重命名表', duplicate: '复制表结构', delete: '清空表', truncate: '截断表', drop: '删除表',
};

export function TableOperation({ database, sessionId, object, operation, disabled, onBusyChange, onDraftChange, beforeExecute, onDone }: {
  database: string; sessionId: string; object: DbObject; operation: TableOperationName; disabled: boolean;
  onBusyChange: (busy: boolean) => void;
  onDraftChange: (dirty: boolean) => void;
  beforeExecute: (next?: DbObject) => (() => void) | undefined;
  onDone: (object?: DbObject) => void;
}) {
  const [name, setName] = useState('');
  const [confirm, setConfirm] = useState(false);
  const request = useRequest();
  useEffect(() => { onBusyChange(request.pending); }, [request.pending, onBusyChange]);
  useEffect(() => () => onBusyChange(false), [onBusyChange]);
  useEffect(() => { onDraftChange(!!name); }, [name, onDraftChange]);
  useEffect(() => () => onDraftChange(false), [onDraftChange]);
  const target = `${database} › ${object.schema} › ${object.name}`;
  const named = operation === 'rename' || operation === 'duplicate';
  const explanation = {
    rename: '在当前 Schema 下修改表名。',
    duplicate: '新表包含列、默认值和索引。数据、外键、触发器和权限需另行处理。使用旧式序列默认值时，新表可能仍引用原序列。',
    delete: '执行 DELETE，触发删除触发器。操作范围是当前表的记录。',
    truncate: '执行 TRUNCATE，保留表定义和序列当前位置，禁止级联截断。',
    drop: '删除表及其数据。若其他对象依赖此表，PostgreSQL 会拒绝操作。',
  }[operation];

  function execute() {
    setConfirm(false);
    if (disabled || request.pending) return;
    const next = operation === 'drop' ? undefined : named ? { ...object, name } : object;
    const release = beforeExecute(named ? next : undefined);
    if (!release) return;
    void request.execute(id => runAction(sessionId, 'tableCommand', {
      schema: object.schema, table: object.name, operation, ...(named ? { name } : {}),
    }, id), () => onDone(next)).finally(release);
  }

  return <div className="scroll pg-detail-scroll">
    <section>
      <h3>{labels[operation]}</h3>
      <p>{target}</p>
      <p className="pg-feedback">{explanation}</p>
      {disabled && <Notice kind="warning">当前处于只读模式或有未结束的事务。</Notice>}
      {request.error && <Notice kind="error">{request.error}</Notice>}
      <form className="pg-form-grid" onSubmit={event => { event.preventDefault(); named ? execute() : setConfirm(true); }}>
        {named && <Field label="新表名"><input className="input" autoFocus value={name} required disabled={request.pending}
          onChange={event => setName(event.target.value)} /></Field>}
        <div className="controls"><Button kind={named ? 'primary' : 'danger'} type="submit"
          disabled={disabled || request.pending || (named && !name.trim())}>{labels[operation]}</Button></div>
      </form>
    </section>
    {confirm && <Confirm title={labels[operation]} text={`${target}。 ${explanation}`} confirmLabel={`确认${labels[operation]}`}
      onCancel={() => setConfirm(false)} onConfirm={execute} />}
  </div>;
}

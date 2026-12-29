import { useEffect, useState } from 'react';
import { Code2, Columns3, Copy, ExternalLink, ListTree } from 'lucide-react';
import { bridge, Button, copyText, IconButton, Notice, runAction, Skeleton, Table, useRequest } from '../ui';
import { kinds, type DbObject } from './types';

export interface ObjectStructure {
  tableComment?: string | null;
  columns: {
    name: string;
    type: string;
    notNull: boolean;
    defaultValue: string | null;
    comment: string | null;
    primaryKey: boolean;
    primaryKeyPosition?: number | null;
    identity?: string;
    generated?: string;
  }[];
  indexes: { name: string; definition: string; oid: string; method: string; unique: boolean; primary: boolean; valid: boolean;
    owner: string; tablespace: string | null; comment: string | null; fields: string[] }[];
  constraints: {
    name: string;
    type: string;
    definition: string;
    oid: string;
    comment: string | null;
    columns?: string[];
    referenceSchema?: string | null;
    referenceTable?: string | null;
    referenceColumns?: string[] | null;
    onDelete?: string | null;
    onUpdate?: string | null;
  }[];
  rules: { name: string; definition: string; oid: string }[];
  triggers: { name: string; definition: string; oid: string; mode: string }[];
}
interface Details extends ObjectStructure {
  sql: string;
  dependencies: { schema: string; name: string; kind: string; identity?: string; direction: 'uses' | 'usedBy' }[];
}

export function ObjectDetails({ sessionId, connectionId, database, visible, object, onNavigate, initialPage, scopeLabel }: {
  connectionId?: string; database?: string; visible: boolean; scopeLabel?: string;
  initialPage?: 'structure' | 'ddl'; sessionId?: string; object: DbObject; onNavigate: (schema: string, name: string, kind: string, identity?: string) => void;
}) {
  const request = useRequest();
  const [result, setDetails] = useState<Details>();
  const [invalidated, setInvalidated] = useState(true);
  const details = invalidated || request.pending || request.error ? undefined : result;
  const [page, setPage] = useState<'structure' | 'dependencies' | 'ddl'>(initialPage ?? 'structure');

  useEffect(() => {
    if (!connectionId || !database) return;
    function changed(event: Event) {
      const scope = (event as CustomEvent).detail;
      if (scope?.connectionId === connectionId && scope.database === database && (!scope.schema || scope.schema === object.schema)) {
        setInvalidated(true);
      }
    }
    window.addEventListener('postgres-table-changed', changed);
    return () => window.removeEventListener('postgres-table-changed', changed);
  }, [connectionId, database, object.schema]);

  function load() {
    setInvalidated(false);
    if (connectionId && database) {
      void request.execute(id => bridge().postgresCatalog(connectionId, database, 'details', { ...object }, id) as Promise<Details>, setDetails);
    } else if (sessionId) {
      void request.execute(id => runAction<Details>(sessionId, 'details', { ...object }, id), setDetails);
    }
  }

  useEffect(() => {
    if (visible && invalidated && !request.pending) load();
  }, [visible, invalidated, request.pending]);

  const isTableLike = object.kind === 'table' || object.kind === 'view' || object.kind === 'materialized view';
  const showColumns = !!details && (details.columns.length > 0 || isTableLike);
  const showConstraints = !!details && (details.constraints.length > 0 || object.kind === 'table');
  const showIndexes = !!details && (details.indexes.length > 0 || object.kind === 'table');
  const hasAnyStructure = showColumns || showConstraints || showIndexes;

  function copyDdl() {
    if (!details?.sql) return;
    copyText(details.sql, '已复制 DDL 到剪贴板');
  }

  return (
    <div className="pane pg-object-details">
      <div className="pg-commandbar toolbar pg-inspector-toolbar">
        <strong title={`${object.schema}.${object.name}`}>{object.name}</strong>
        <div className="command-group" role="group" aria-label="对象详情工具栏">
          <IconButton icon={Columns3} label="结构" aria-pressed={page === 'structure'} onClick={() => setPage('structure')} />
          <IconButton icon={Code2} label="DDL" title="查看 DDL" aria-pressed={page === 'ddl'} onClick={() => setPage('ddl')} />
          <IconButton icon={ListTree} label="依赖" aria-pressed={page === 'dependencies'} onClick={() => setPage('dependencies')} />
        </div>
      </div>
      {scopeLabel && <p className="pg-inspection-path" title={scopeLabel}>{scopeLabel}</p>}
      {request.error && !invalidated && <Notice kind="error">{request.error}</Notice>}
      {!details && (
        request.pending || invalidated
          ? <Skeleton rows={5} />
          : <p className="placeholder"><Button onClick={load}>重试读取</Button></p>
      )}
      {details && (
        <div className="scroll pg-detail-scroll">
          {page === 'structure' && (
            <>
              {showColumns && (
                <section>
                  <h3>列</h3>
                  <Table
                    headers={['名称', '类型', '可为空', '默认值', '注释']}
                    rows={details.columns.map((col) => [col.name, col.type, col.notNull ? '否' : '是', col.defaultValue, col.comment])}
                    empty="此对象没有列信息。"
                  />
                </section>
              )}
              {showConstraints && (
                <section>
                  <h3>约束</h3>
                  <Table
                    headers={['名称', '类型', '定义']}
                    rows={details.constraints.map((entry) => [entry.name, entry.type, entry.definition])}
                    empty="此对象没有约束。"
                  />
                </section>
              )}
              {showIndexes && (
                <section>
                  <h3>索引</h3>
                  <Table
                    headers={['名称', '定义']}
                    rows={details.indexes.map((entry) => [entry.name, entry.definition])}
                    empty="此对象没有索引。"
                  />
                </section>
              )}
              {!hasAnyStructure && (
                <section>
                  <div className="pg-detail-ddl-head">
                    <h3>对象定义</h3>
                    {details.sql && <IconButton icon={Copy} label="复制 DDL" onClick={copyDdl} />}
                  </div>
                  <pre className="code-block">{details.sql || '没有可显示的结构或定义。'}</pre>
                </section>
              )}
            </>
          )}
          {page === 'dependencies' && (['uses', 'usedBy'] as const).map((direction) => (
            <section key={direction}>
              <h3>{direction === 'uses' ? '引用的对象' : '引用此对象的对象'}</h3>
              {details.dependencies.filter((entry) => entry.direction === direction).map((entry, index) => (
                <div className="pg-library-row" key={`${entry.schema}.${entry.name}-${index}`}>
                  <button type="button" onClick={() => onNavigate(entry.schema, entry.name, entry.kind, entry.identity)}>
                    <ExternalLink size={13} /> {entry.schema}.{entry.name}
                  </button>
                  <span className="pg-muted">{kinds[entry.kind as keyof typeof kinds] ?? entry.kind}</span>
                </div>
              ))}
              {!details.dependencies.some((entry) => entry.direction === direction) && <p className="placeholder">没有记录到依赖。</p>}
            </section>
          ))}
          {page === 'ddl' && (
            <section>
              <div className="pg-detail-ddl-head">
                <h3>对象定义</h3>
                {details.sql && <IconButton icon={Copy} label="复制 DDL" onClick={copyDdl} />}
              </div>
              <pre className="code-block">{details.sql || '没有可显示的定义。'}</pre>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

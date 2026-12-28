import type { ObjectStructure } from './ObjectDetails';

export type DesignTab = 'columns' | 'indexes' | 'foreignKeys' | 'uniques' | 'checks' | 'comment' | 'sql';
export type IndexMethod = 'btree' | 'hash' | 'gin' | 'gist' | 'brin';
export type FkAction = 'NO ACTION' | 'RESTRICT' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT';
export type IdentityMode = '' | 'by_default' | 'always';

export interface PgTypeMeta {
  name: string;
  hasLength?: boolean;
  hasScale?: boolean;
  isInteger?: boolean;
}

export const PG_TYPES: PgTypeMeta[] = [
  { name: 'bigint', isInteger: true },
  { name: 'integer', isInteger: true },
  { name: 'smallint', isInteger: true },
  { name: 'bigserial' },
  { name: 'serial' },
  { name: 'smallserial' },
  { name: 'numeric', hasLength: true, hasScale: true },
  { name: 'decimal', hasLength: true, hasScale: true },
  { name: 'real' },
  { name: 'double precision' },
  { name: 'boolean' },
  { name: 'varchar', hasLength: true },
  { name: 'char', hasLength: true },
  { name: 'text' },
  { name: 'bytea' },
  { name: 'date' },
  { name: 'time', hasLength: true },
  { name: 'timestamp', hasLength: true },
  { name: 'timestamptz', hasLength: true },
  { name: 'timetz', hasLength: true },
  { name: 'interval' },
  { name: 'uuid' },
  { name: 'json' },
  { name: 'jsonb' },
  { name: 'inet' },
  { name: 'cidr' },
  { name: 'macaddr' },
  { name: 'xml' },
];

export const FK_ACTIONS: FkAction[] = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'];
export const INDEX_METHODS: IndexMethod[] = ['btree', 'hash', 'gin', 'gist', 'brin'];

export const DEFAULT_SHORTCUTS = [
  { label: 'now()', value: 'now()' },
  { label: 'CURRENT_TIMESTAMP', value: 'CURRENT_TIMESTAMP' },
  { label: 'gen_random_uuid()', value: 'gen_random_uuid()' },
  { label: '0', value: '0' },
  { label: 'true', value: 'true' },
  { label: 'false', value: 'false' },
  { label: "''", value: "''" },
];

export interface ColumnDraft {
  uid: string;
  originalName?: string;
  name: string;
  baseType: string;
  length: string;
  scale: string;
  isArray: boolean;
  notNull: boolean;
  primaryKeyOrder: number | null;
  defaultExpression: string;
  identity: IdentityMode;
  comment: string;
  deleted?: boolean;
}

export interface IndexDraft {
  uid: string;
  originalName?: string;
  name: string;
  columns: string[];
  method: IndexMethod;
  unique: boolean;
  comment: string;
  deleted?: boolean;
}

export interface ForeignKeyDraft {
  uid: string;
  originalName?: string;
  name: string;
  columns: string[];
  referenceSchema: string;
  referenceTable: string;
  referenceColumns: string[];
  onDelete: FkAction;
  onUpdate: FkAction;
  comment: string;
  deleted?: boolean;
}

export interface UniqueDraft {
  uid: string;
  originalName?: string;
  name: string;
  columns: string[];
  comment: string;
  deleted?: boolean;
}

export interface CheckDraft {
  uid: string;
  originalName?: string;
  name: string;
  expression: string;
  comment: string;
  deleted?: boolean;
}

export interface TableDraft {
  schema: string;
  table: string;
  tableComment: string;
  primaryKeyName: string;
  columns: ColumnDraft[];
  indexes: IndexDraft[];
  foreignKeys: ForeignKeyDraft[];
  uniques: UniqueDraft[];
  checks: CheckDraft[];
}

export interface DesignValidationError {
  tab: DesignTab;
  rowUid?: string;
  field?: string;
  message: string;
}

export type DesignOperation =
  | {
      kind: 'column';
      name: string;
      type: string;
      notNull?: boolean;
      defaultValue?: string | null;
      defaultExpression?: string | null;
      identity?: 'by_default' | 'always' | null;
      comment?: string | null;
    }
  | { kind: 'renameColumn'; name: string; to: string }
  | { kind: 'dropColumn'; name: string }
  | {
      kind: 'alterColumn';
      name: string;
      type?: string;
      notNull?: boolean;
      defaultValue?: string | null;
      defaultExpression?: string | null;
      identity?: 'by_default' | 'always' | null;
      comment?: string | null;
    }
  | { kind: 'index'; name: string; columns: string[]; method?: IndexMethod; unique?: boolean; comment?: string | null }
  | { kind: 'primary'; name: string; columns: string[] }
  | { kind: 'unique'; name: string; columns: string[]; comment?: string | null }
  | {
      kind: 'foreign';
      name: string;
      columns: string[];
      referenceSchema: string;
      referenceTable: string;
      referenceColumns: string[];
      onDelete?: FkAction;
      onUpdate?: FkAction;
      comment?: string | null;
    }
  | { kind: 'check'; name: string; expression: string; comment?: string | null }
  | { kind: 'tableComment'; comment?: string | null }
  | { kind: 'dropIndex'; name: string }
  | { kind: 'dropConstraint'; name: string };

const SUPPORTED_TYPE_REGEX =
  /^(?:smallint|integer|bigint|smallserial|serial|bigserial|decimal|numeric|real|double precision|boolean|text|char|character|varchar|character varying|bytea|date|time|timestamp|timestamptz|timetz|interval|uuid|json|jsonb|inet|cidr|macaddr|xml)(?:\(\d{1,4}(?:,\s*-?\d{1,4})?\))?(?: (?:with|without) time zone)?(?:\[\])*$/i;

export function newUid(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2, 12);
}

export function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function truncateIdent(value: string): string {
  let out = '';
  let bytes = 0;
  for (const ch of value) {
    const len = utf8Length(ch);
    if (bytes + len > 63) break;
    out += ch;
    bytes += len;
  }
  return out || 'obj';
}

export function hasUnquotedSemicolon(value: string): boolean {
  let inQuote = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "'") {
      if (inQuote && value[i + 1] === "'") { i++; continue; }
      inQuote = !inQuote;
    } else if (ch === ';' && !inQuote) {
      return true;
    }
  }
  return false;
}

export function getTypeMeta(baseType: string): PgTypeMeta | undefined {
  const lower = baseType.trim().toLowerCase();
  const normalized = lower === 'character varying' ? 'varchar' : lower === 'character' ? 'char' : lower;
  return PG_TYPES.find(item => item.name === normalized);
}

export function parsePgType(rawType: string): { baseType: string; length: string; scale: string; isArray: boolean } {
  let text = rawType.trim();
  let isArray = false;
  while (text.endsWith('[]')) {
    isArray = true;
    text = text.slice(0, -2).trim();
  }
  let length = '';
  let scale = '';
  let suffix = '';

  const tzMatch = text.match(/^(timestamp|time)(?:\((\d+)\))?\s+(with|without)\s+time\s+zone$/i);
  if (tzMatch) {
    const base = tzMatch[1].toLowerCase();
    const withTz = tzMatch[3].toLowerCase() === 'with';
    length = tzMatch[2] ?? '';
    return {
      baseType: withTz ? (base === 'timestamp' ? 'timestamptz' : 'timetz') : base,
      length,
      scale: '',
      isArray,
    };
  }

  const modMatch = text.match(/^(.+?)\(\s*(-?\d+)\s*(?:,\s*(-?\d+)\s*)?\)(.*)$/);
  if (modMatch) {
    text = modMatch[1].trim();
    length = modMatch[2];
    scale = modMatch[3] ?? '';
    suffix = modMatch[4].trim();
  }

  const lower = `${text}${suffix ? ' ' + suffix : ''}`.toLowerCase();
  const aliasMap: Record<string, string> = {
    'character varying': 'varchar',
    character: 'char',
    int4: 'integer',
    int8: 'bigint',
    int2: 'smallint',
    bool: 'boolean',
    float8: 'double precision',
    float4: 'real',
  };
  return { baseType: aliasMap[lower] ?? lower, length, scale, isArray };
}

export function composePgType(col: Pick<ColumnDraft, 'baseType' | 'length' | 'scale' | 'isArray'>): string {
  const base = col.baseType.trim();
  if (!base) return '';
  const meta = getTypeMeta(base);
  let mod = '';
  const len = col.length.trim();
  const scale = col.scale.trim();
  if (len && (meta?.hasLength || !meta)) {
    mod = scale && meta?.hasScale ? `(${len}, ${scale})` : `(${len})`;
  }
  return `${base}${mod}${col.isArray ? '[]' : ''}`;
}

export function createEmptyColumn(partial: Partial<ColumnDraft> = {}): ColumnDraft {
  return {
    uid: newUid(),
    name: '',
    baseType: 'bigint',
    length: '',
    scale: '',
    isArray: false,
    notNull: false,
    primaryKeyOrder: null,
    defaultExpression: '',
    identity: '',
    comment: '',
    ...partial,
  };
}

export function createEmptyDraft(schema = 'public'): TableDraft {
  return {
    schema,
    table: '',
    tableComment: '',
    primaryKeyName: '',
    columns: [createEmptyColumn({ name: 'id', baseType: 'bigint', notNull: true, primaryKeyOrder: 1, identity: 'by_default' })],
    indexes: [],
    foreignKeys: [],
    uniques: [],
    checks: [],
  };
}

function unquoteSimple(ident: string): string {
  const trimmed = ident.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll('""', '"');
  }
  return trimmed;
}

function unwrapCheckDefinition(definition: string): string {
  const trimmed = definition.trim().replace(/^CHECK\s*/i, '');
  if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.startsWith('(') && inner.endsWith(')')) {
      return inner.slice(1, -1).trim();
    }
    return inner;
  }
  return trimmed;
}

export function structureToDraft(schema: string, table: string, structure: ObjectStructure): TableDraft {
  const pkConstraint = structure.constraints.find(c => c.type === 'p');
  const pkColumnNames = pkConstraint?.columns ?? [];

  const columns: ColumnDraft[] = structure.columns.map(col => {
    const parsed = parsePgType(col.type);
    const pkPos = col.primaryKeyPosition ?? (pkColumnNames.includes(col.name) ? pkColumnNames.indexOf(col.name) + 1 : null);
    const identity: IdentityMode = col.identity === 'a' ? 'always' : col.identity === 'd' ? 'by_default' : '';
    return {
      uid: newUid(),
      originalName: col.name,
      name: col.name,
      baseType: parsed.baseType,
      length: parsed.length,
      scale: parsed.scale,
      isArray: parsed.isArray,
      notNull: col.notNull,
      primaryKeyOrder: pkPos && pkPos > 0 ? pkPos : null,
      defaultExpression: identity ? '' : (col.defaultValue ?? ''),
      identity,
      comment: col.comment ?? '',
    };
  });

  const constraintBackedIndexNames = new Set(
    structure.constraints.filter(c => c.type === 'p' || c.type === 'u').map(c => c.name),
  );

  const indexes: IndexDraft[] = structure.indexes
    .filter(idx => !idx.primary && !constraintBackedIndexNames.has(idx.name))
    .map(idx => ({
      uid: newUid(),
      originalName: idx.name,
      name: idx.name,
      columns: (idx.fields ?? []).map(unquoteSimple),
      method: INDEX_METHODS.includes(idx.method as IndexMethod) ? (idx.method as IndexMethod) : 'btree',
      unique: idx.unique,
      comment: idx.comment ?? '',
    }));

  const foreignKeys: ForeignKeyDraft[] = structure.constraints
    .filter(c => c.type === 'f')
    .map(c => ({
      uid: newUid(),
      originalName: c.name,
      name: c.name,
      columns: c.columns ?? [],
      referenceSchema: c.referenceSchema || schema,
      referenceTable: c.referenceTable || '',
      referenceColumns: c.referenceColumns ?? [],
      onDelete: FK_ACTIONS.includes(c.onDelete as FkAction) ? (c.onDelete as FkAction) : 'NO ACTION',
      onUpdate: FK_ACTIONS.includes(c.onUpdate as FkAction) ? (c.onUpdate as FkAction) : 'NO ACTION',
      comment: c.comment ?? '',
    }));

  const uniques: UniqueDraft[] = structure.constraints
    .filter(c => c.type === 'u')
    .map(c => ({
      uid: newUid(),
      originalName: c.name,
      name: c.name,
      columns: c.columns ?? [],
      comment: c.comment ?? '',
    }));

  const checks: CheckDraft[] = structure.constraints
    .filter(c => c.type === 'c')
    .map(c => ({
      uid: newUid(),
      originalName: c.name,
      name: c.name,
      expression: unwrapCheckDefinition(c.definition),
      comment: c.comment ?? '',
    }));

  return {
    schema,
    table,
    tableComment: structure.tableComment ?? '',
    primaryKeyName: pkConstraint?.name ?? '',
    columns,
    indexes,
    foreignKeys,
    uniques,
    checks,
  };
}

export function cloneDraft(draft: TableDraft): TableDraft {
  return JSON.parse(JSON.stringify(draft)) as TableDraft;
}

export function togglePrimaryKey(columns: ColumnDraft[], targetUid: string): ColumnDraft[] {
  const target = columns.find(c => c.uid === targetUid && !c.deleted);
  if (!target) return columns;
  if (target.primaryKeyOrder !== null) {
    const next = columns.map(c => c.uid === targetUid ? { ...c, primaryKeyOrder: null } : c);
    return normalizePrimaryKeyOrder(next);
  }
  const maxOrder = columns.reduce((max, c) => !c.deleted && c.primaryKeyOrder ? Math.max(max, c.primaryKeyOrder) : max, 0);
  return columns.map(c => c.uid === targetUid ? { ...c, primaryKeyOrder: maxOrder + 1, notNull: true } : c);
}

export function normalizePrimaryKeyOrder(columns: ColumnDraft[]): ColumnDraft[] {
  const ordered = columns
    .filter(c => !c.deleted && c.primaryKeyOrder !== null)
    .sort((a, b) => (a.primaryKeyOrder ?? 0) - (b.primaryKeyOrder ?? 0));
  const orderMap = new Map(ordered.map((c, idx) => [c.uid, idx + 1]));
  return columns.map(c => ({
    ...c,
    primaryKeyOrder: !c.deleted && orderMap.has(c.uid) ? orderMap.get(c.uid)! : null,
  }));
}

function validIdentifier(name: string): string | null {
  if (!name.trim()) return '名称不能为空';
  if (name.includes('\0')) return '不能包含空字符';
  if (utf8Length(name.trim()) > 63) return '标识符最多 63 个 UTF-8 字节';
  return null;
}

export function validateTableDraft(draft: TableDraft): DesignValidationError[] {
  const errors: DesignValidationError[] = [];

  const schemaErr = validIdentifier(draft.schema);
  if (schemaErr) errors.push({ tab: 'columns', field: 'schema', message: `Schema：${schemaErr}` });

  const tableErr = validIdentifier(draft.table);
  if (tableErr) errors.push({ tab: 'columns', field: 'table', message: `表名：${tableErr}` });

  const activeColumns = draft.columns.filter(c => !c.deleted);
  if (!activeColumns.length) {
    errors.push({ tab: 'columns', message: '表至少需要包含一个有效字段。' });
  }

  const colNames = new Set<string>();
  const activeColSet = new Set<string>();
  for (const col of activeColumns) {
    const trimmed = col.name.trim();
    const err = validIdentifier(col.name);
    if (err) {
      errors.push({ tab: 'columns', rowUid: col.uid, field: 'name', message: `字段名称：${err}` });
    } else if (colNames.has(trimmed)) {
      errors.push({ tab: 'columns', rowUid: col.uid, field: 'name', message: `字段名「${trimmed}」重复` });
    } else {
      colNames.add(trimmed);
      activeColSet.add(trimmed);
    }

    const fullType = composePgType(col);
    if (!col.baseType.trim()) {
      errors.push({ tab: 'columns', rowUid: col.uid, field: 'baseType', message: `字段「${trimmed || '未命名'}」缺少数据类型` });
    } else if (!SUPPORTED_TYPE_REGEX.test(fullType)) {
      errors.push({ tab: 'columns', rowUid: col.uid, field: 'baseType', message: `字段「${trimmed || '未命名'}」类型「${fullType}」不受支持` });
    }

    if (col.length.trim()) {
      const len = Number(col.length.trim());
      if (!Number.isInteger(len) || len <= 0 || len > 10485760) {
        errors.push({ tab: 'columns', rowUid: col.uid, field: 'length', message: `字段「${trimmed || '未命名'}」长度需为正整数` });
      }
      if (col.scale.trim()) {
        const sc = Number(col.scale.trim());
        if (!Number.isInteger(sc) || sc < 0 || sc > len) {
          errors.push({ tab: 'columns', rowUid: col.uid, field: 'scale', message: `字段「${trimmed || '未命名'}」小数点不能大于长度` });
        }
      }
    } else if (col.scale.trim()) {
      errors.push({ tab: 'columns', rowUid: col.uid, field: 'scale', message: `字段「${trimmed || '未命名'}」填写小数点前请先填写长度` });
    }

    if (col.primaryKeyOrder !== null && !col.notNull) {
      errors.push({ tab: 'columns', rowUid: col.uid, field: 'notNull', message: `主键字段「${trimmed || '未命名'}」必须设置为非空` });
    }

    const meta = getTypeMeta(col.baseType);
    if (col.identity) {
      if (!meta?.isInteger) {
        errors.push({ tab: 'columns', rowUid: col.uid, field: 'identity', message: `字段「${trimmed || '未命名'}」只有整型（smallint/integer/bigint）支持自增` });
      }
      if (col.defaultExpression.trim()) {
        errors.push({ tab: 'columns', rowUid: col.uid, field: 'defaultExpression', message: `字段「${trimmed || '未命名'}」自增列不能同时设置默认值` });
      }
    }
    if (col.defaultExpression && hasUnquotedSemicolon(col.defaultExpression)) {
      errors.push({ tab: 'columns', rowUid: col.uid, field: 'defaultExpression', message: `字段「${trimmed || '未命名'}」默认值不能包含分号` });
    }
  }

  const indexNames = new Set<string>();
  for (const idx of draft.indexes.filter(i => !i.deleted)) {
    const nm = idx.name.trim();
    if (nm) {
      const err = validIdentifier(nm);
      if (err) errors.push({ tab: 'indexes', rowUid: idx.uid, field: 'name', message: `索引「${nm}」：${err}` });
      else if (indexNames.has(nm)) errors.push({ tab: 'indexes', rowUid: idx.uid, field: 'name', message: `索引名「${nm}」重复` });
      else indexNames.add(nm);
    }
    if (!idx.columns.length) {
      errors.push({ tab: 'indexes', rowUid: idx.uid, field: 'columns', message: `索引「${nm || '未命名'}」至少需要选择一个字段` });
    } else if (idx.columns.some(c => !activeColSet.has(c))) {
      errors.push({ tab: 'indexes', rowUid: idx.uid, field: 'columns', message: `索引「${nm || '未命名'}」引用了已删除或不存在的字段` });
    }
  }

  const constraintNames = new Set<string>();
  const registerConstraintName = (tab: DesignTab, uid: string, name: string, kindLabel: string) => {
    const nm = name.trim();
    if (!nm) return;
    const err = validIdentifier(nm);
    if (err) errors.push({ tab, rowUid: uid, field: 'name', message: `${kindLabel}「${nm}」：${err}` });
    else if (constraintNames.has(nm)) errors.push({ tab, rowUid: uid, field: 'name', message: `约束名「${nm}」重复` });
    else constraintNames.add(nm);
  };

  for (const fk of draft.foreignKeys.filter(f => !f.deleted)) {
    const label = fk.name.trim() || '外键';
    registerConstraintName('foreignKeys', fk.uid, fk.name, '外键');
    if (!fk.columns.length) {
      errors.push({ tab: 'foreignKeys', rowUid: fk.uid, field: 'columns', message: `${label}：请选择本表字段` });
    } else if (fk.columns.some(c => !activeColSet.has(c))) {
      errors.push({ tab: 'foreignKeys', rowUid: fk.uid, field: 'columns', message: `${label}：引用了不存在或已删除的本表字段` });
    }
    if (!fk.referenceSchema.trim()) {
      errors.push({ tab: 'foreignKeys', rowUid: fk.uid, field: 'referenceSchema', message: `${label}：请选择引用 Schema` });
    }
    if (!fk.referenceTable.trim()) {
      errors.push({ tab: 'foreignKeys', rowUid: fk.uid, field: 'referenceTable', message: `${label}：请选择引用表` });
    }
    if (!fk.referenceColumns.length) {
      errors.push({ tab: 'foreignKeys', rowUid: fk.uid, field: 'referenceColumns', message: `${label}：请选择引用字段` });
    } else if (fk.columns.length && fk.columns.length !== fk.referenceColumns.length) {
      errors.push({ tab: 'foreignKeys', rowUid: fk.uid, field: 'referenceColumns', message: `${label}：本表字段数（${fk.columns.length}）与引用字段数（${fk.referenceColumns.length}）必须一致` });
    }
  }

  for (const uq of draft.uniques.filter(u => !u.deleted)) {
    const label = uq.name.trim() || '唯一键';
    registerConstraintName('uniques', uq.uid, uq.name, '唯一键');
    if (!uq.columns.length) {
      errors.push({ tab: 'uniques', rowUid: uq.uid, field: 'columns', message: `${label}：至少选择一个字段` });
    } else if (uq.columns.some(c => !activeColSet.has(c))) {
      errors.push({ tab: 'uniques', rowUid: uq.uid, field: 'columns', message: `${label}：引用了不存在或已删除的字段` });
    }
  }

  for (const chk of draft.checks.filter(c => !c.deleted)) {
    const label = chk.name.trim() || '检查约束';
    registerConstraintName('checks', chk.uid, chk.name, '检查约束');
    if (!chk.expression.trim()) {
      errors.push({ tab: 'checks', rowUid: chk.uid, field: 'expression', message: `${label}：检查表达式不能为空` });
    } else if (hasUnquotedSemicolon(chk.expression)) {
      errors.push({ tab: 'checks', rowUid: chk.uid, field: 'expression', message: `${label}：检查表达式不能包含分号` });
    }
  }

  return errors;
}

const qi = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const qLit = (val: string) => `E'${val.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
const qRel = (schema: string, table: string) => `${qi(schema)}.${qi(table)}`;

function autoIndexName(table: string, idx: IndexDraft, seq: number): string {
  return idx.name.trim() || truncateIdent(`${idx.unique ? 'uniq' : 'idx'}_${table || 'table'}_${idx.columns.join('_') || seq}`);
}
function autoFkName(table: string, fk: ForeignKeyDraft, seq: number): string {
  return fk.name.trim() || truncateIdent(`fk_${table || 'table'}_${fk.columns.join('_') || seq}`);
}
function autoUniqueName(table: string, uq: UniqueDraft, seq: number): string {
  return uq.name.trim() || truncateIdent(`uq_${table || 'table'}_${uq.columns.join('_') || seq}`);
}
function autoCheckName(table: string, chk: CheckDraft, seq: number): string {
  return chk.name.trim() || truncateIdent(`chk_${table || 'table'}_${seq}`);
}

export function diffTableDraft(
  mode: 'create' | 'alter',
  initial: TableDraft | undefined,
  draft: TableDraft,
): { operations: DesignOperation[]; previewSql: string; changeCount: number } {
  const operations: DesignOperation[] = [];
  const tableName = draft.table.trim() || 'untitled_table';
  const schemaName = draft.schema.trim() || 'public';
  const activeCols = draft.columns.filter(c => !c.deleted && c.name.trim());
  const pkCols = [...activeCols]
    .filter(c => c.primaryKeyOrder !== null)
    .sort((a, b) => (a.primaryKeyOrder ?? 0) - (b.primaryKeyOrder ?? 0))
    .map(c => c.name.trim());

  if (mode === 'create' || !initial) {
    for (const col of activeCols) {
      operations.push({
        kind: 'column',
        name: col.name.trim(),
        type: composePgType(col),
        ...(col.notNull ? { notNull: true } : {}),
        ...(col.identity ? { identity: col.identity } : {}),
        ...(!col.identity && col.defaultExpression.trim() ? { defaultExpression: col.defaultExpression.trim() } : {}),
        ...(col.comment.trim() ? { comment: col.comment.trim() } : {}),
      });
    }
    if (pkCols.length) {
      operations.push({
        kind: 'primary',
        name: draft.primaryKeyName.trim() || truncateIdent(`${tableName}_pkey`),
        columns: pkCols,
      });
    }
    draft.uniques.filter(u => !u.deleted && u.columns.length).forEach((uq, i) => {
      operations.push({
        kind: 'unique',
        name: autoUniqueName(tableName, uq, i + 1),
        columns: uq.columns,
        ...(uq.comment.trim() ? { comment: uq.comment.trim() } : {}),
      });
    });
    draft.foreignKeys.filter(f => !f.deleted && f.columns.length && f.referenceTable && f.referenceColumns.length).forEach((fk, i) => {
      operations.push({
        kind: 'foreign',
        name: autoFkName(tableName, fk, i + 1),
        columns: fk.columns,
        referenceSchema: fk.referenceSchema,
        referenceTable: fk.referenceTable,
        referenceColumns: fk.referenceColumns,
        onDelete: fk.onDelete,
        onUpdate: fk.onUpdate,
        ...(fk.comment.trim() ? { comment: fk.comment.trim() } : {}),
      });
    });
    draft.checks.filter(c => !c.deleted && c.expression.trim()).forEach((chk, i) => {
      operations.push({
        kind: 'check',
        name: autoCheckName(tableName, chk, i + 1),
        expression: chk.expression.trim(),
        ...(chk.comment.trim() ? { comment: chk.comment.trim() } : {}),
      });
    });
    draft.indexes.filter(idx => !idx.deleted && idx.columns.length).forEach((idx, i) => {
      operations.push({
        kind: 'index',
        name: autoIndexName(tableName, idx, i + 1),
        columns: idx.columns,
        method: idx.method,
        unique: idx.unique,
        ...(idx.comment.trim() ? { comment: idx.comment.trim() } : {}),
      });
    });
    if (draft.tableComment.trim()) {
      operations.push({ kind: 'tableComment', comment: draft.tableComment.trim() });
    }
    return {
      operations,
      previewSql: renderPreviewSql('create', schemaName, tableName, operations),
      changeCount: operations.length,
    };
  }

  // Alter mode diff
  const initColByUid = new Map(initial.columns.map(c => [c.uid, c]));
  const renameMap = new Map<string, string>();
  for (const col of draft.columns) {
    if (!col.deleted && col.originalName && col.name.trim() && col.originalName !== col.name.trim()) {
      renameMap.set(col.originalName, col.name.trim());
    }
  }
  const mapColNames = (cols: string[]) => cols.map(c => renameMap.get(c) ?? c);

  // 1. Primary key diff
  const initPkCols = [...initial.columns]
    .filter(c => c.primaryKeyOrder !== null)
    .sort((a, b) => (a.primaryKeyOrder ?? 0) - (b.primaryKeyOrder ?? 0))
    .map(c => c.name);
  const mappedInitPkCols = mapColNames(initPkCols);
  const pkChanged = JSON.stringify(mappedInitPkCols) !== JSON.stringify(pkCols);

  const dropIndexes: DesignOperation[] = [];
  const dropConstraints: DesignOperation[] = [];
  const createIndexes: DesignOperation[] = [];
  const createConstraints: DesignOperation[] = [];

  if (pkChanged && initPkCols.length) {
    dropConstraints.push({ kind: 'dropConstraint', name: initial.primaryKeyName || truncateIdent(`${tableName}_pkey`) });
  }

  // Indexes diff
  const initIdxByUid = new Map(initial.indexes.map(i => [i.uid, i]));
  draft.indexes.forEach((idx, i) => {
    const orig = initIdxByUid.get(idx.uid);
    if (idx.deleted) {
      if (orig?.originalName) dropIndexes.push({ kind: 'dropIndex', name: orig.originalName });
      return;
    }
    const targetName = autoIndexName(tableName, idx, i + 1);
    if (!orig) {
      if (idx.columns.length) {
        createIndexes.push({
          kind: 'index',
          name: targetName,
          columns: idx.columns,
          method: idx.method,
          unique: idx.unique,
          ...(idx.comment.trim() ? { comment: idx.comment.trim() } : {}),
        });
      }
      return;
    }
    const changed =
      orig.name !== targetName ||
      JSON.stringify(mapColNames(orig.columns)) !== JSON.stringify(idx.columns) ||
      orig.method !== idx.method ||
      orig.unique !== idx.unique ||
      orig.comment !== idx.comment.trim();
    if (changed) {
      if (orig.originalName) dropIndexes.push({ kind: 'dropIndex', name: orig.originalName });
      if (idx.columns.length) {
        createIndexes.push({
          kind: 'index',
          name: targetName,
          columns: idx.columns,
          method: idx.method,
          unique: idx.unique,
          ...(idx.comment.trim() ? { comment: idx.comment.trim() } : {}),
        });
      }
    }
  });

  // Uniques diff
  const initUniqueByUid = new Map(initial.uniques.map(u => [u.uid, u]));
  draft.uniques.forEach((uq, i) => {
    const orig = initUniqueByUid.get(uq.uid);
    if (uq.deleted) {
      if (orig?.originalName) dropConstraints.push({ kind: 'dropConstraint', name: orig.originalName });
      return;
    }
    const targetName = autoUniqueName(tableName, uq, i + 1);
    if (!orig) {
      if (uq.columns.length) {
        createConstraints.push({
          kind: 'unique',
          name: targetName,
          columns: uq.columns,
          ...(uq.comment.trim() ? { comment: uq.comment.trim() } : {}),
        });
      }
      return;
    }
    const changed =
      orig.name !== targetName ||
      JSON.stringify(mapColNames(orig.columns)) !== JSON.stringify(uq.columns) ||
      orig.comment !== uq.comment.trim();
    if (changed) {
      if (orig.originalName) dropConstraints.push({ kind: 'dropConstraint', name: orig.originalName });
      if (uq.columns.length) {
        createConstraints.push({
          kind: 'unique',
          name: targetName,
          columns: uq.columns,
          ...(uq.comment.trim() ? { comment: uq.comment.trim() } : {}),
        });
      }
    }
  });

  // Foreign keys diff
  const initFkByUid = new Map(initial.foreignKeys.map(f => [f.uid, f]));
  draft.foreignKeys.forEach((fk, i) => {
    const orig = initFkByUid.get(fk.uid);
    if (fk.deleted) {
      if (orig?.originalName) dropConstraints.push({ kind: 'dropConstraint', name: orig.originalName });
      return;
    }
    const targetName = autoFkName(tableName, fk, i + 1);
    const valid = fk.columns.length && fk.referenceTable && fk.referenceColumns.length;
    if (!orig) {
      if (valid) {
        createConstraints.push({
          kind: 'foreign',
          name: targetName,
          columns: fk.columns,
          referenceSchema: fk.referenceSchema,
          referenceTable: fk.referenceTable,
          referenceColumns: fk.referenceColumns,
          onDelete: fk.onDelete,
          onUpdate: fk.onUpdate,
          ...(fk.comment.trim() ? { comment: fk.comment.trim() } : {}),
        });
      }
      return;
    }
    const changed =
      orig.name !== targetName ||
      JSON.stringify(mapColNames(orig.columns)) !== JSON.stringify(fk.columns) ||
      orig.referenceSchema !== fk.referenceSchema ||
      orig.referenceTable !== fk.referenceTable ||
      JSON.stringify(orig.referenceColumns) !== JSON.stringify(fk.referenceColumns) ||
      orig.onDelete !== fk.onDelete ||
      orig.onUpdate !== fk.onUpdate ||
      orig.comment !== fk.comment.trim();
    if (changed) {
      if (orig.originalName) dropConstraints.push({ kind: 'dropConstraint', name: orig.originalName });
      if (valid) {
        createConstraints.push({
          kind: 'foreign',
          name: targetName,
          columns: fk.columns,
          referenceSchema: fk.referenceSchema,
          referenceTable: fk.referenceTable,
          referenceColumns: fk.referenceColumns,
          onDelete: fk.onDelete,
          onUpdate: fk.onUpdate,
          ...(fk.comment.trim() ? { comment: fk.comment.trim() } : {}),
        });
      }
    }
  });

  // Checks diff
  const initChkByUid = new Map(initial.checks.map(c => [c.uid, c]));
  draft.checks.forEach((chk, i) => {
    const orig = initChkByUid.get(chk.uid);
    if (chk.deleted) {
      if (orig?.originalName) dropConstraints.push({ kind: 'dropConstraint', name: orig.originalName });
      return;
    }
    const targetName = autoCheckName(tableName, chk, i + 1);
    if (!orig) {
      if (chk.expression.trim()) {
        createConstraints.push({
          kind: 'check',
          name: targetName,
          expression: chk.expression.trim(),
          ...(chk.comment.trim() ? { comment: chk.comment.trim() } : {}),
        });
      }
      return;
    }
    const changed =
      orig.name !== targetName ||
      orig.expression.trim() !== chk.expression.trim() ||
      orig.comment !== chk.comment.trim();
    if (changed) {
      if (orig.originalName) dropConstraints.push({ kind: 'dropConstraint', name: orig.originalName });
      if (chk.expression.trim()) {
        createConstraints.push({
          kind: 'check',
          name: targetName,
          expression: chk.expression.trim(),
          ...(chk.comment.trim() ? { comment: chk.comment.trim() } : {}),
        });
      }
    }
  });

  // Column changes
  const columnOps: DesignOperation[] = [];
  const dropColumnOps: DesignOperation[] = [];
  for (const col of draft.columns) {
    const orig = initColByUid.get(col.uid);
    if (col.deleted) {
      if (orig?.originalName) dropColumnOps.push({ kind: 'dropColumn', name: orig.originalName });
      continue;
    }
    const curName = col.name.trim();
    if (!orig) {
      if (curName) {
        columnOps.push({
          kind: 'column',
          name: curName,
          type: composePgType(col),
          ...(col.notNull ? { notNull: true } : {}),
          ...(col.identity ? { identity: col.identity } : {}),
          ...(!col.identity && col.defaultExpression.trim() ? { defaultExpression: col.defaultExpression.trim() } : {}),
          ...(col.comment.trim() ? { comment: col.comment.trim() } : {}),
        });
      }
      continue;
    }
    const oldName = orig.originalName ?? orig.name;
    let activeName = oldName;
    if (curName && curName !== oldName) {
      columnOps.push({ kind: 'renameColumn', name: oldName, to: curName });
      activeName = curName;
    }

    const oldType = composePgType(orig);
    const newType = composePgType(col);
    const patch: Extract<DesignOperation, { kind: 'alterColumn' }> = { kind: 'alterColumn', name: activeName };
    let hasAttrChange = false;

    if (oldType !== newType && newType) { patch.type = newType; hasAttrChange = true; }
    if (orig.notNull !== col.notNull) { patch.notNull = col.notNull; hasAttrChange = true; }
    if (orig.identity !== col.identity) {
      patch.identity = col.identity || null;
      hasAttrChange = true;
    }
    const oldDef = orig.defaultExpression.trim();
    const newDef = col.identity ? '' : col.defaultExpression.trim();
    if (oldDef !== newDef) {
      patch.defaultExpression = newDef || null;
      hasAttrChange = true;
    }
    const oldComment = orig.comment.trim();
    const newComment = col.comment.trim();
    if (oldComment !== newComment) {
      patch.comment = newComment || null;
      hasAttrChange = true;
    }
    if (hasAttrChange) columnOps.push(patch);
  }

  operations.push(...dropIndexes, ...dropConstraints, ...columnOps);
  if (pkChanged && pkCols.length) {
    operations.push({
      kind: 'primary',
      name: draft.primaryKeyName.trim() || truncateIdent(`${tableName}_pkey`),
      columns: pkCols,
    });
  }
  operations.push(...createConstraints, ...createIndexes, ...dropColumnOps);
  if (initial.tableComment.trim() !== draft.tableComment.trim()) {
    operations.push({ kind: 'tableComment', comment: draft.tableComment.trim() || null });
  }

  return {
    operations,
    previewSql: renderPreviewSql('alter', schemaName, tableName, operations),
    changeCount: operations.length,
  };
}

export function renderPreviewSql(mode: 'create' | 'alter', schema: string, table: string, operations: DesignOperation[]): string {
  if (!operations.length) return '-- 暂无待变更内容';
  const rel = qRel(schema, table);
  const statements: string[] = [];

  if (mode === 'create') {
    const colOps = operations.filter((op): op is Extract<DesignOperation, { kind: 'column' }> => op.kind === 'column');
    if (colOps.length) {
      const defs = colOps.map(op => {
        let defClause = '';
        if (op.identity === 'always') defClause = ' GENERATED ALWAYS AS IDENTITY';
        else if (op.identity === 'by_default') defClause = ' GENERATED BY DEFAULT AS IDENTITY';
        else if (typeof op.defaultExpression === 'string') defClause = ` DEFAULT ${op.defaultExpression}`;
        else if (typeof op.defaultValue === 'string') defClause = ` DEFAULT ${qLit(op.defaultValue)}`;
        return `${qi(op.name)} ${op.type}${defClause}${op.notNull ? ' NOT NULL' : ''}`;
      });
      statements.push(`CREATE TABLE ${rel} (\n  ${defs.join(',\n  ')}\n)`);
    }
  }

  for (const op of operations) {
    const alter = (clause: string) => statements.push(`ALTER TABLE ${rel} ${clause}`);
    switch (op.kind) {
      case 'column':
        if (mode === 'alter') {
          let defClause = '';
          if (op.identity === 'always') defClause = ' GENERATED ALWAYS AS IDENTITY';
          else if (op.identity === 'by_default') defClause = ' GENERATED BY DEFAULT AS IDENTITY';
          else if (typeof op.defaultExpression === 'string') defClause = ` DEFAULT ${op.defaultExpression}`;
          else if (typeof op.defaultValue === 'string') defClause = ` DEFAULT ${qLit(op.defaultValue)}`;
          alter(`ADD COLUMN ${qi(op.name)} ${op.type}${defClause}${op.notNull ? ' NOT NULL' : ''}`);
        }
        if (op.comment) statements.push(`COMMENT ON COLUMN ${rel}.${qi(op.name)} IS ${qLit(op.comment)}`);
        break;
      case 'renameColumn':
        alter(`RENAME COLUMN ${qi(op.name)} TO ${qi(op.to)}`);
        break;
      case 'dropColumn':
        alter(`DROP COLUMN ${qi(op.name)}`);
        break;
      case 'alterColumn':
        if (op.identity === null) alter(`ALTER COLUMN ${qi(op.name)} DROP IDENTITY IF EXISTS`);
        if (op.type) alter(`ALTER COLUMN ${qi(op.name)} TYPE ${op.type}`);
        if (op.notNull !== undefined) alter(`ALTER COLUMN ${qi(op.name)} ${op.notNull ? 'SET' : 'DROP'} NOT NULL`);
        if (op.defaultExpression === null || op.defaultValue === null) alter(`ALTER COLUMN ${qi(op.name)} DROP DEFAULT`);
        if (typeof op.defaultExpression === 'string') alter(`ALTER COLUMN ${qi(op.name)} SET DEFAULT ${op.defaultExpression}`);
        else if (typeof op.defaultValue === 'string') alter(`ALTER COLUMN ${qi(op.name)} SET DEFAULT ${qLit(op.defaultValue)}`);
        if (op.identity === 'always' || op.identity === 'by_default') {
          alter(`ALTER COLUMN ${qi(op.name)} ADD GENERATED ${op.identity === 'always' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`);
        }
        if (op.comment !== undefined) {
          statements.push(`COMMENT ON COLUMN ${rel}.${qi(op.name)} IS ${op.comment ? qLit(op.comment) : 'NULL'}`);
        }
        break;
      case 'index': {
        const methodClause = op.method && op.method !== 'btree' ? ` USING ${op.method}` : '';
        statements.push(`CREATE ${op.unique ? 'UNIQUE ' : ''}INDEX ${qi(op.name)} ON ${rel}${methodClause} (${op.columns.map(qi).join(', ')})`);
        if (op.comment) statements.push(`COMMENT ON INDEX ${qRel(schema, op.name)} IS ${qLit(op.comment)}`);
        break;
      }
      case 'primary':
        alter(`ADD CONSTRAINT ${qi(op.name)} PRIMARY KEY (${op.columns.map(qi).join(', ')})`);
        break;
      case 'unique':
        alter(`ADD CONSTRAINT ${qi(op.name)} UNIQUE (${op.columns.map(qi).join(', ')})`);
        if (op.comment) statements.push(`COMMENT ON CONSTRAINT ${qi(op.name)} ON ${rel} IS ${qLit(op.comment)}`);
        break;
      case 'foreign':
        alter(
          `ADD CONSTRAINT ${qi(op.name)} FOREIGN KEY (${op.columns.map(qi).join(', ')}) REFERENCES ${qRel(op.referenceSchema, op.referenceTable)} (${op.referenceColumns.map(qi).join(', ')})` +
          `${op.onUpdate ? ` ON UPDATE ${op.onUpdate}` : ''}${op.onDelete ? ` ON DELETE ${op.onDelete}` : ''}`,
        );
        if (op.comment) statements.push(`COMMENT ON CONSTRAINT ${qi(op.name)} ON ${rel} IS ${qLit(op.comment)}`);
        break;
      case 'check':
        alter(`ADD CONSTRAINT ${qi(op.name)} CHECK (${op.expression})`);
        if (op.comment) statements.push(`COMMENT ON CONSTRAINT ${qi(op.name)} ON ${rel} IS ${qLit(op.comment)}`);
        break;
      case 'tableComment':
        statements.push(`COMMENT ON TABLE ${rel} IS ${op.comment ? qLit(op.comment) : 'NULL'}`);
        break;
      case 'dropIndex':
        statements.push(`DROP INDEX ${qRel(schema, op.name)}`);
        break;
      case 'dropConstraint':
        alter(`DROP CONSTRAINT ${qi(op.name)}`);
        break;
    }
  }

  return statements.length ? statements.join(';\n\n') + ';' : '-- 暂无待变更内容';
}

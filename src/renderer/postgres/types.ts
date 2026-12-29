export const kinds = {
  table: '表', view: '视图', 'materialized view': '物化视图', index: '索引', function: '函数', sequence: '序列',
};

export interface DbObject {
  schema: string;
  name: string;
  kind: keyof typeof kinds;
  identity: string;
  owner?: string;
  comment?: string | null;
}

export interface Result {
  headers: string[];
  rows: unknown[][];
  rowCount: number;
  command: string;
  truncated: boolean;
  transaction: boolean;
  resolvedRelation?: string;
}

export interface ScriptResult {
  results: Result[];
  statementCount: number;
  transaction: boolean;
  catalogChanged: boolean;
  outcome: 'committed' | 'rolledBack' | 'pending';
}

export interface Column {
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: string | null;
  generated: string;
  identity: string;
}
export interface Rows extends Result {
  rows: (string | null)[][];
  columns: Column[];
  primaryKey: string[];
  generated: string[];
  hasMore: boolean;
}

export const filterOperators = {
  eq: '等于', ne: '不等于', lt: '小于', lte: '小于等于', gt: '大于', gte: '大于等于',
  contains: '包含', startsWith: '开头是', isNull: '为空（NULL）', notNull: '非空（NOT NULL）',
};
export interface Filter { column: string; op: keyof typeof filterOperators; value?: string; join?: 'and' | 'or' }
export interface Sort { column: string; direction: 'asc' | 'desc' }
export interface Criteria { filters: Filter[]; sort: Sort[]; match: 'all' | 'any' }
export const emptyCriteria: Criteria = { filters: [], sort: [], match: 'all' };

export function canBrowse(object: DbObject) {
  return object.kind === 'table' || object.kind === 'view' || object.kind === 'materialized view';
}
export function relation(object: DbObject) { return { schema: object.schema, table: object.name }; }

import { useContextMenu, type MenuEntry } from '../ContextMenu';

export type TableCommand = 'data' | 'design' | 'create' | 'ddl' | 'copyName' | 'copyDdl' | 'import' | 'export' | 'rename' | 'duplicate' | 'delete' | 'truncate' | 'drop';
export const tableCommands: [TableCommand, string][] = [
  ['data', '打开表'], ['design', '设计表'], ['create', '新建表'], ['ddl', '查看 DDL'],
  ['copyName', '复制表名'], ['copyDdl', '复制 DDL'], ['import', '导入 CSV…'], ['export', '导出 CSV…'], ['duplicate', '复制表结构…'], ['rename', '重命名表…'],
  ['delete', '清空表…'], ['truncate', '截断表…'], ['drop', '删除表…'],
];
export function tableEntries(object: boolean, readOnly: boolean, run: (command: TableCommand) => void, refresh: () => void): MenuEntry[] {
  return [...tableCommands.map(([command, label]) => ({
    label,
    action: () => run(command),
    disabled: (!object && !['create', 'import', 'export'].includes(command)) ||
      (readOnly && !['data', 'ddl', 'copyName', 'copyDdl', 'export'].includes(command)),
    separator: ['import', 'delete'].includes(command),
    danger: ['delete', 'truncate', 'drop'].includes(command),
  })), { label: '刷新', action: refresh, separator: true }];
}

export function useTableMenu() { return useContextMenu('表操作'); }

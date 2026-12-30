import { isPgPrototype } from '../tauri-bridge';
import type { KeyboardEvent } from 'react';
import { copyShortcut, useContextMenu, type MenuEntry } from '../ContextMenu';
import { copyText, formatShortcut } from '../ui';

type TableName = { schema: string; name: string };

export function nameEntry(text: string, label: string): MenuEntry {
  return { label, shortcut: formatShortcut(['mod', 'C']), action: () => copyText(text, '已' + label) };
}

export function copyTableName(object: TableName, qualified = false) {
  const quote = (value: string) => '"' + value.replaceAll('"', '""') + '"';
  const text = qualified ? [object.schema, object.name].map(quote).join('.') : object.name;
  copyText(text, qualified ? '已复制完整表名' : '已复制表名');
}

export function tableNameShortcut(event: KeyboardEvent, object: TableName) {
  copyShortcut(event, tableNameEntries(object));
}

export function tableNameEntries(object: TableName): MenuEntry[] {
  return [
    nameEntry(object.name, '复制表名'),
    { label: '复制完整表名', shortcut: formatShortcut(['mod', 'shift', 'C']), action: () => copyTableName(object, true) },
  ];
}

export type TableCommand = 'data' | 'design' | 'create' | 'ddl' | 'copyName' | 'copyDdl' | 'import' | 'export' | 'rename' | 'duplicate' | 'delete' | 'truncate' | 'drop';
export const tableCommands: [TableCommand, string][] = [
  ['data', '打开表'], ['design', '设计表'], ['create', '新建表'], ['ddl', '查看 DDL'],
  ['copyName', '复制表名'], ['copyDdl', '复制 DDL'], ['import', '导入 CSV…'], ['export', '导出 CSV…'], ['duplicate', '复制表结构…'], ['rename', '重命名表…'],
  ['delete', '清空表…'], ['truncate', '截断表…'], ['drop', '删除表…'],
];
export function tableEntries(object: TableName | undefined, readOnly: boolean, run: (command: TableCommand) => void, refresh: () => void): MenuEntry[] {
  const entries = tableCommands.flatMap<MenuEntry>(([command, label]) => {
    if (command === 'copyName') return object ? tableNameEntries(object) : [];
    return [{
      label,
      action: () => run(command),
      disabled: (isPgPrototype && !['data', 'ddl', 'copyDdl'].includes(command)) ||
        (!object && !['create', 'import', 'export'].includes(command)) ||
        (readOnly && !['data', 'ddl', 'copyDdl', 'export'].includes(command)),
      separator: ['import', 'delete'].includes(command),
      danger: ['delete', 'truncate', 'drop'].includes(command),
    }];
  });
  return [...entries, { label: '刷新', action: refresh, separator: true }];
}

export function useTableMenu() { return useContextMenu('表操作'); }

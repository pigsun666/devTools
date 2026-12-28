import type { ObjectStructure } from './ObjectDetails';
import type { NodeKind, TreeInspection } from './TreeInspection';

type Entry = Pick<Extract<TreeInspection, { subtitle: string }>, 'title' | 'facts' | 'definition'> & { kind?: NodeKind };
type Group = { label: string; kind: NodeKind; entries: Entry[] };
const yesNo = (value: boolean) => value ? '是' : '否';

const constraintGroups = [
  ['p', '主键', 'primary'], ['f', '外键', 'foreign'], ['u', '唯一约束', 'unique'],
  ['c', '检查约束', 'check'], ['x', '排除约束', 'exclude'],
] as const;
const triggerModes: Record<string, string> = { O: '正常', D: '禁用', R: '仅副本', A: '始终' };

export function tableInspectionGroups(details: ObjectStructure): Group[] {
  return [
    { label: '字段', kind: 'column', entries: details.columns.map(column => ({
      title: column.name, kind: column.primaryKey ? 'primary' : 'column',
      facts: [['数据类型', column.type], ['非空', yesNo(column.notNull)], ['主键', yesNo(column.primaryKey)],
        ['默认值', column.defaultValue], ['注释', column.comment]],
    })) },
    { label: '索引', kind: 'index', entries: details.indexes.map(index => ({
      title: index.name, definition: index.definition,
      facts: [['字段', index.fields.join(', ')], ['索引方法', index.method], ['唯一', yesNo(index.unique)], ['主键', yesNo(index.primary)],
        ['有效', yesNo(index.valid)], ['OID', index.oid], ['所有者', index.owner], ['表空间', index.tablespace], ['注释', index.comment]],
    })) },
    ...constraintGroups.map(([type, label, kind]) => ({
      label, kind, entries: details.constraints.filter(constraint => constraint.type === type).map(constraint => ({
        title: constraint.name, definition: constraint.definition, facts: [['OID', constraint.oid], ['注释', constraint.comment]] as Entry['facts'],
      })),
    })),
    { label: '规则', kind: 'rule', entries: details.rules.map(rule => ({
      title: rule.name, definition: rule.definition, facts: [['OID', rule.oid]],
    })) },
    { label: '触发器', kind: 'trigger', entries: details.triggers.map(trigger => ({
      title: trigger.name, definition: trigger.definition, facts: [['OID', trigger.oid], ['启用状态', triggerModes[trigger.mode] ?? trigger.mode]],
    })) },
  ];
}

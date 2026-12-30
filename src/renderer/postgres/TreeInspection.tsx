import { BadgeCheck, Columns3, Database, Eye, Folder, FunctionSquare, GitFork, Hash, KeyRound, Layers3, Link2, ListTree, ShieldCheck, Table2, Workflow, Zap } from 'lucide-react';
import { ObjectDetails } from './ObjectDetails';
import { kinds, type DbObject } from './types';

export const nodeIcons = {
  database: Database, schema: Folder, table: Table2, view: Eye, 'materialized view': Layers3,
  function: FunctionSquare, sequence: Hash, index: ListTree, column: Columns3, primary: KeyRound,
  foreign: Link2, unique: BadgeCheck, check: ShieldCheck, exclude: GitFork, rule: Workflow, trigger: Zap,
};

export type NodeKind = keyof typeof nodeIcons;
type Fact = [label: string, value: string | number | null | undefined];
type InspectionBase = { key: string; database: string; schema?: string; parent?: string; title: string; kind: NodeKind };
export type TreeInspection = InspectionBase & (
  | { object: DbObject; facts?: never }
  | { object?: never; subtitle: string; facts?: Fact[]; definition?: string }
);
export type SidebarInspection = TreeInspection & { connectionId: string; connectionName: string };

export function NodeIcon({ kind, size = 14 }: { kind: NodeKind; size?: number }) {
  const Icon = nodeIcons[kind];
  return <Icon data-pg-icon={kind} className="pg-object-icon" size={size} aria-hidden="true" />;
}

export function TreeInspectionPanel({ selection, visible, onNavigate }: {
  selection: SidebarInspection;
  visible: boolean;
  onNavigate: (schema: string, name: string, kind: DbObject['kind'], identity?: string) => void;
}) {
  const context = [selection.connectionName, selection.database, selection.schema, selection.parent].filter(Boolean);
  const path = context.join(' / ');
  if (selection.object) return <ObjectDetails key={JSON.stringify([selection.connectionId, selection.key])} connectionId={selection.connectionId}
    database={selection.database} scopeLabel={path} visible={visible} object={selection.object}
    onNavigate={(schema, name, kind, identity) => {
      if (Object.hasOwn(kinds, kind)) onNavigate(schema, name, kind as DbObject['kind'], identity);
    }} />;

  return <div className="scroll pg-tree-inspection" aria-label="所选对象详情">
    <header className="pg-inspection-heading">
      <span className="pg-inspection-symbol"><NodeIcon kind={selection.kind} size={22} /></span>
      <div><strong title={selection.title}>{selection.title}</strong><span>{selection.subtitle}</span></div>
    </header>
    <p className="pg-inspection-path" title={path}>{path}</p>
    {!!selection.facts?.length && <dl className="pg-inspection-facts">
      {selection.facts.map(([label, value]) => <div key={label}>
        <dt>{label}</dt><dd>{value ?? '—'}</dd>
      </div>)}
    </dl>}
    {selection.definition && <pre className="code-block">{selection.definition}</pre>}
  </div>;
}

import { isPgPrototype } from './tauri-bridge';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Database, FileCode2, Moon, PanelLeft, PanelRight, Plus, Search, Sun, Table2, Terminal } from 'lucide-react';
import { toolOrder, type ConnectionSummary, type Tool } from '../shared/contracts';
import type { PgTreeObject } from './PostgresTree';
import { bridge, Kbd, toolIcons, toolLabels } from './ui';

export interface PaletteTargetDatabase {
  summary: ConnectionSummary;
  database: string;
}

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  detail?: string;
  shortcut?: string[];
  icon: typeof Search;
  action: () => void;
}

export function CommandPalette({
  open,
  onClose,
  connections,
  activeDatabase,
  onOpenConnection,
  onOpenObject,
  onNewConnection,
  onNewQuery,
  onSwitchTool,
  onToggleNavigation,
  onToggleInspector,
}: {
  open: boolean;
  onClose: () => void;
  connections: ConnectionSummary[];
  activeDatabase?: PaletteTargetDatabase;
  onOpenConnection: (summary: ConnectionSummary) => void;
  onOpenObject: (summary: ConnectionSummary, database: string, object: PgTreeObject) => void;
  onNewConnection: () => void;
  onNewQuery?: () => void;
  onSwitchTool: (tool: Tool) => void;
  onToggleNavigation: () => void;
  onToggleInspector: () => void;
}) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [catalogObjects, setCatalogObjects] = useState<PgTreeObject[]>([]);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
  }, [open]);

  useEffect(() => {
    if (!open || !activeDatabase) {
      setCatalogObjects([]);
      return;
    }
    const id = crypto.randomUUID();
    let cancelled = false;
    void bridge().postgresCatalog(activeDatabase.summary.id, activeDatabase.database, 'completion', {}, id)
      .then(res => {
        if (cancelled) return;
        const { objects } = res as { objects: PgTreeObject[] };
        setCatalogObjects(objects.filter(obj => obj.kind === 'table' || obj.kind === 'view' || obj.kind === 'materialized view'));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      void bridge().cancel(id).catch(() => undefined);
    };
  }, [open, activeDatabase?.summary.id, activeDatabase?.database]);

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];

    if (onNewQuery && activeDatabase) {
      list.push({
        id: 'cmd:new-query',
        group: '常用操作',
        label: `新建 SQL 查询 (${activeDatabase.database})`,
        shortcut: ['mod', 'T'],
        icon: FileCode2,
        action: () => { onNewQuery(); onClose(); },
      });
    }

    list.push({
      id: 'cmd:new-connection',
      group: '常用操作',
      label: '新建连接',
      shortcut: ['mod', 'N'],
      icon: Plus,
      action: () => { onNewConnection(); onClose(); },
    });

    list.push(
      {
        id: 'cmd:toggle-nav',
        group: '视图与外观',
        label: '切换连接导航侧栏',
        icon: PanelLeft,
        action: () => { onToggleNavigation(); onClose(); },
      },
      {
        id: 'cmd:toggle-inspector',
        group: '视图与外观',
        label: '切换对象检查器',
        icon: PanelRight,
        action: () => { onToggleInspector(); onClose(); },
      },
      {
        id: 'cmd:theme-dark',
        group: '视图与外观',
        label: '切换主题：深色模式',
        icon: Moon,
        action: () => {
          document.documentElement.dataset.theme = 'dark';
          localStorage.setItem('devtools.appearance.theme', 'dark');
          void window.desktop?.setTitleBarTheme?.('dark').catch(() => undefined);
          onClose();
        },
      },
      {
        id: 'cmd:theme-light',
        group: '视图与外观',
        label: '切换主题：浅色模式',
        icon: Sun,
        action: () => {
          document.documentElement.dataset.theme = 'light';
          localStorage.setItem('devtools.appearance.theme', 'light');
          void window.desktop?.setTitleBarTheme?.('light').catch(() => undefined);
          onClose();
        },
      },
    );

    for (const toolName of toolOrder) {
      if (isPgPrototype && toolName !== 'postgres') continue;
      list.push({
        id: `tool:${toolName}`,
        group: '切换工具',
        label: `切换到 ${toolLabels[toolName]}`,
        icon: toolIcons[toolName],
        action: () => { onSwitchTool(toolName); onClose(); },
      });
    }

    for (const conn of connections) {
      list.push({
        id: `conn:${conn.id}`,
        group: '本地连接',
        label: conn.name,
        detail: `${toolLabels[conn.tool]} · ${conn.host}:${conn.port}`,
        icon: toolIcons[conn.tool],
        action: () => { onOpenConnection(conn); onClose(); },
      });
    }

    if (activeDatabase) {
      for (const obj of catalogObjects) {
        list.push({
          id: `obj:${obj.schema}.${obj.name}.${obj.kind}`,
          group: `${activeDatabase.database} 数据表与视图`,
          label: `${obj.schema}.${obj.name}`,
          detail: obj.kind === 'table' ? '表' : obj.kind === 'view' ? '视图' : '物化视图',
          icon: obj.kind === 'table' ? Table2 : Database,
          action: () => { onOpenObject(activeDatabase.summary, activeDatabase.database, obj); onClose(); },
        });
      }
    }

    const q = query.trim().toLowerCase();
    if (!q) return list.slice(0, 40);
    return list.filter(item =>
      item.label.toLowerCase().includes(q) ||
      (item.detail?.toLowerCase().includes(q) ?? false) ||
      item.group.toLowerCase().includes(q),
    ).slice(0, 50);
  }, [query, connections, activeDatabase, catalogObjects, onNewQuery, onNewConnection, onOpenConnection, onOpenObject, onSwitchTool, onToggleNavigation, onToggleInspector, onClose]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, open]);

  if (!open) return null;

  const grouped = new Map<string, { item: PaletteItem; index: number }[]>();
  items.forEach((item, index) => {
    const arr = grouped.get(item.group) ?? [];
    arr.push({ item, index });
    grouped.set(item.group, arr);
  });

  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div
        className="palette-dialog"
        role="dialog"
        aria-label="命令面板"
        onMouseDown={e => e.stopPropagation()}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            if (items.length) setSelectedIndex(i => (i + 1) % items.length);
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            if (items.length) setSelectedIndex(i => (i - 1 + items.length) % items.length);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            items[selectedIndex]?.action();
          }
        }}
      >
        <div className="palette-input-row">
          <Search size={15} aria-hidden />
          <input
            className="palette-input"
            autoFocus
            aria-label="搜索连接、数据表或命令"
            placeholder={activeDatabase ? `搜索 ${activeDatabase.database} 的表、连接或命令…` : '搜索连接或命令…'}
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          <Kbd keys={['Esc']} />
        </div>
        <div className="palette-list" ref={listRef} role="listbox" aria-label="匹配结果">
          {!items.length && (
            <div className="placeholder" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Terminal size={14} />没有匹配的连接、对象或命令。
            </div>
          )}
          {Array.from(grouped, ([groupName, entries]) => (
            <div key={groupName}>
              <div className="palette-section-title">{groupName}</div>
              {entries.map(({ item, index }) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={index === selectedIndex}
                    className="palette-item"
                    onMouseEnter={() => setSelectedIndex(index)}
                    onClick={item.action}
                  >
                    <Icon size={14} aria-hidden />
                    <span>{item.label}</span>
                    {item.detail && <small>{item.detail}</small>}
                    {item.shortcut && <Kbd keys={item.shortcut} />}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

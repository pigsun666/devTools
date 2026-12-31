import { z } from 'zod';
import { toolOrder } from '../shared/contracts';
import type { MigrationPreview } from './tauri-bridge';

const theme = 'devtools.appearance.theme';
const layout = 'devtools.layout.v2';
const legacy = 'devtools.queryDrafts.v2:';
const drafts = 'devtools.queryDrafts.v3:';
const history = 'devtools.queryHistory.v3:';

const text = z.string();
const queryHistory = z.array(z.object({ sql: text, createdAt: z.number().finite() }));
const queries = z.object({
  activeId: text.optional(),
  queries: z.array(z.object({
    id: text, name: text, sql: text, savedId: text.optional(), savedSql: text.optional(), savedDatabase: text.optional(),
  })).min(1),
  history: queryHistory.optional(),
});
const tab = z.object({
  type: z.literal('connection'), connectionId: text, database: text.optional(), schema: text.optional(),
  object: z.object({
    schema: text, name: text, identity: text,
    kind: z.enum(['table', 'view', 'materialized view', 'function', 'sequence', 'index']),
  }).optional(),
  // Restore views only. Never replay edit, import, export or destructive commands.
  command: z.enum(['data', 'design', 'ddl', 'browseTables']).optional().catch(undefined),
});
const workspace = z.object({
  tool: z.enum(toolOrder).optional(), sidebarWidth: z.number().finite().optional(), inspectorWidth: z.number().finite().optional(),
  navigationVisible: z.boolean().optional(), inspectorVisible: z.boolean().optional(),
  activeTabIndex: z.number().int().optional(), tabs: z.array(tab).default([]),
});

type Entry = { key: string; value: string; previous: string | null };
export type StoragePlan = { preferences: Entry[]; sql: Entry[]; skipped: number };

// PostgreSQL names can contain colons, quotes and brackets. Parse the two
// serialized arrays without splitting inside a quoted database name.
function validScope(key: string, postgres: Set<string>) {
  if (key.startsWith(legacy)) {
    const [id, ...name] = key.slice(legacy.length).split(':');
    return postgres.has(id) && !!name.join(':');
  }
  if (!key.startsWith(history) && !key.startsWith(drafts)) return false;
  const draft = key.startsWith(drafts);
  const raw = key.slice(draft ? drafts.length : history.length);
  const pair = /^\[("(?:[^"\\]|\\.)*"),("(?:[^"\\]|\\.)*")\]/.exec(raw);
  if (!pair || !postgres.has(JSON.parse(pair[1])) || !JSON.parse(pair[2])) return false;
  const scope = raw.slice(pair[0].length);
  if (!draft) return scope === '';
  return scope.startsWith(':') && z.array(text.nullable()).length(5).safeParse(JSON.parse(scope.slice(1))).success;
}

export function storagePlan(preview: MigrationPreview, storage: Pick<Storage, 'getItem'>): StoragePlan {
  const plan: StoragePlan = { preferences: [], sql: [], skipped: 0 };
  const profiles = new Map(preview.profiles.map(item => [item.id, item.tool]));
  const postgres = new Set(preview.profiles.filter(p => p.tool === 'postgres').map(p => p.id));
  for (const [key, raw] of Object.entries(preview.storage)) {
    const previous = storage.getItem(key);
    try {
      if (key === theme) {
        const value = z.enum(['dark', 'light', 'system', 'teal', 'violet', 'ocean', 'sand']).parse(raw);
        plan.preferences.push({ key, value, previous });
      } else if (key === layout) {
        const saved = workspace.parse(JSON.parse(raw));
        const active = saved.tabs[saved.activeTabIndex ?? -1];
        saved.tabs = saved.tabs.filter(item => profiles.has(item.connectionId)).slice(0, 24);
        for (const item of saved.tabs) {
          // Redis and Kafka restore a disconnected tab with no auto-open database.
          if (profiles.get(item.connectionId) !== 'postgres') {
            delete item.database;
            delete item.schema;
            delete item.object;
            delete item.command;
          }
        }
        saved.activeTabIndex = saved.tabs.indexOf(active);
        plan.preferences.push({ key, value: JSON.stringify(saved), previous });
      } else if (previous === null && validScope(key, postgres)) {
        const schema = key.startsWith(history) ? z.object({ history: queryHistory }) : queries;
        plan.sql.push({ key, value: JSON.stringify(schema.parse(JSON.parse(raw))), previous });
      } else {
        plan.skipped++;
      }
    } catch {
      plan.skipped++;
    }
  }
  return plan;
}

// Write only after explicit confirmation. Roll back quota failures and failed
// native commits, leaving the encrypted archive available for a retry.
export async function commitStorage(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  entries: Entry[], commit: () => Promise<void>) {
  const written: Entry[] = [];
  try {
    for (const item of entries) {
      if (storage.getItem(item.key) !== item.previous) throw new Error('本地数据已变化，请重新预览。');
      try { storage.setItem(item.key, item.value); }
      catch { throw new Error('本地存储空间不足或不可写。可取消勾选草稿、历史或布局后重新导入。'); }
      written.push(item);
    }
    await commit();
  } catch (error) {
    for (const { key, previous } of written.reverse()) {
      if (previous === null) storage.removeItem(key);
      else storage.setItem(key, previous);
    }
    throw error;
  }
}

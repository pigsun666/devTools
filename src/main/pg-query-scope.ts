import type { Client } from 'pg';
import { qualified, quoteIdentifier } from './pg-data';

// Recognize the single-table SELECT forms the workbench can qualify without parsing arbitrary SQL.
const name = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z_0-9$]*)`;
const column = String.raw`(?:${name}\s*\.\s*)?(?:\*|${name})`;
const projection = String.raw`(?:COUNT\s*\(\s*\*\s*\)|${column})(?:\s+AS\s+${name})?`;
const select = new RegExp(
  String.raw`^(\s*SELECT\s+(?:DISTINCT\s+)?${projection}(?:\s*,\s*${projection})*\s+FROM\s+)(${name})([\s\S]*)$`, 'i',
);
const clause = String.raw`(?:WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|OFFSET|FETCH)\b`;
const tail = new RegExp(String.raw`^(?:\s+(?:AS\s+)?(?!${clause})${name})?(?:\s+${clause}[^;]*)?\s*;?\s*$`, 'i');

export async function resolveQueryScope(client: Client, sql: string): Promise<{ sql: string; resolvedRelation?: string }> {
  const parsed = select.exec(sql);
  if (!parsed) return { sql };
  const [, before, identifier, after] = parsed;
  if (!tail.test(after) || /^(?:ONLY|LATERAL)$/i.test(identifier) ||
      /\b(?:SELECT|JOIN|UNION|INTERSECT|EXCEPT|FOR\s+(?:NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE))\b/i.test(after)) return { sql };
  const relation = identifier.startsWith('"')
    ? identifier.slice(1, -1).replaceAll('""', '"')
    : identifier.replace(/[A-Z]/g, letter => letter.toLowerCase());
  if (Buffer.byteLength(relation) > 63) return { sql };

  const candidates = await client.query<{ schema: string }>(
    `SELECT n.nspname AS schema
       FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND n.nspname <> 'information_schema' AND pg_catalog.left(n.nspname, 3) <> 'pg_'
        AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
        AND pg_catalog.to_regclass($1) IS NULL
      ORDER BY n.nspname
      LIMIT 6`,
    [quoteIdentifier(relation), relation],
  );
  if (candidates.rows.length === 0) return { sql };
  if (candidates.rows.length > 1) {
    const names = candidates.rows.slice(0, 5).map(row => qualified(row.schema, relation)).join('、');
    throw new Error(`找到同名表「${relation}」，请明确表名或选择 Schema：${names}${candidates.rows.length > 5 ? '等' : ''}。`);
  }
  const resolvedRelation = qualified(candidates.rows[0].schema, relation);
  return { sql: before + resolvedRelation + after, resolvedRelation };
}

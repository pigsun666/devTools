import { Fragment } from 'react';
import { canBrowse, kinds, type DbObject } from './types';

const pattern = /\/\*|--[^\r\n]*|\$[A-Za-z_][A-Za-z_0-9]*\$|\$\$|[eE]'|'|"|;|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z_0-9]*\b/g;
const keywords = new Set(`SELECT FROM WHERE AS WITH RECURSIVE AND OR NOT NULL IS IN EXISTS ORDER BY ASC DESC
LIMIT OFFSET GROUP HAVING DISTINCT UNION ALL EXCEPT INTERSECT JOIN LEFT RIGHT OUTER INNER FULL CROSS ON
INSERT INTO VALUES RETURNING UPDATE SET DELETE CREATE TABLE VIEW MATERIALIZED FUNCTION PROCEDURE TYPE INDEX
PRIMARY KEY FOREIGN REFERENCES UNIQUE CHECK ALTER DROP ADD COLUMN CONSTRAINT DEFAULT TRUE FALSE CAST CASE WHEN
THEN ELSE END BEGIN COMMIT ROLLBACK EXPLAIN ANALYZE WINDOW OVER PARTITION USING LATERAL
DO TRUNCATE HAVING FETCH NEXT ROWS ONLY NULLS FIRST LAST BETWEEN ILIKE LIKE`.split(/\s+/));

interface Token { start: number; end: number; kind: 'comment' | 'string' | 'number' | 'keyword' | 'semicolon' | 'plain' }
function tokenize(sql: string): Token[] {
  const regex = new RegExp(pattern.source, 'g');
  const tokens: Token[] = [];
  for (const match of (function* () {
    let next;
    while ((next = regex.exec(sql))) yield next;
  })()) {
    const value = match[0];
    const start = match.index;
    let kind: Token['kind'] = 'plain';
    if (value.startsWith('--')) kind = 'comment';
    else if (value === '/*') {
      kind = 'comment';
      let depth = 1;
      while (regex.lastIndex < sql.length && depth > 0) {
        const marker = sql.slice(regex.lastIndex, regex.lastIndex + 2);
        if (marker === '/*') depth++;
        if (marker === '*/') depth--;
        regex.lastIndex += marker === '/*' || marker === '*/' ? 2 : 1;
      }
    } else if (value.startsWith('$')) {
      kind = 'string';
      const close = sql.indexOf(value, regex.lastIndex);
      regex.lastIndex = close < 0 ? sql.length : close + value.length;
    } else if (value.endsWith("'") || value === '"') {
      kind = 'string';
      const delimiter = value.at(-1);
      while (regex.lastIndex < sql.length) {
        const char = sql[regex.lastIndex++];
        if (char === '\\' && value.length === 2) regex.lastIndex++;
        if (char === delimiter) {
          if (sql[regex.lastIndex] !== delimiter) break;
          regex.lastIndex++;
        }
      }
      regex.lastIndex = Math.min(sql.length, regex.lastIndex);
    } else if (value === ';') kind = 'semicolon';
    else if (/^\d/.test(value)) kind = 'number';
    else if (keywords.has(value.toUpperCase())) kind = 'keyword';
    tokens.push({ start, end: regex.lastIndex, kind });
  }
  return tokens;
}

export function statementRange(sql: string, cursor: number) {
  let start = 0;
  for (const token of tokenize(sql)) {
    if (token.kind !== 'semicolon') continue;
    if (token.start >= cursor) return { start, end: token.start };
    if (cursor === token.end && sql.slice(start, token.start).trim()) return { start, end: token.end };
    start = token.end;
  }
  return { start, end: sql.length };
}

export function statementAt(sql: string, cursor: number) {
  const { start, end } = statementRange(sql, cursor);
  return sql.slice(start, end).trim();
}

export function statementCount(sql: string) {
  let count = 0;
  let start = 0;
  const meaningful = (from: number, to: number) => tokenize(sql.slice(from, to)).some(token => token.kind !== 'comment');
  for (const token of tokenize(sql)) {
    if (token.kind !== 'semicolon') continue;
    if (meaningful(start, token.start)) count++;
    start = token.end;
  }
  return count + Number(meaningful(start, sql.length));
}

export type SuggestionColumn = { name: string; type: string; schema: string; relation: string };
type Reference = { schema: string; name: string; alias: string };
type Candidate = { label: string; detail: string; insert: string; category: 'keyword' | 'schema' | 'relation' | 'column' | 'function'; signature?: string };
const identifierPattern = String.raw`"(?:[^"]|"")*"|[\p{L}_][\p{L}\p{N}_$]*`;
const currentName = /[\p{L}_][\p{L}\p{N}_$]*$/u;
const followingName = /^[\p{L}\p{N}_$]*/u;
const nameAfterDot = new RegExp(`(?:${identifierPattern})\\s*\\.\\s*$`, 'u');
const relationContext = /\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+$/i;
const quoteName = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const unquote = (name: string) => name.startsWith('"') ? name.slice(1).replace(/"$/, '').replaceAll('""', '"') : name.toLowerCase();
const completionKeywords = [...keywords, 'ORDER BY', 'GROUP BY'];

export function referencedRelations(sql: string, cursor: number, objects: DbObject[], schema?: string): Reference[] {
  const text = statementAt(sql, cursor);
  let masked = text;
  for (const token of tokenize(text).reverse()) {
    if (token.kind === 'comment' || (token.kind === 'string' && text[token.start] !== '"')) {
      masked = masked.slice(0, token.start) + ' '.repeat(token.end - token.start) + masked.slice(token.end);
    }
  }
  const pattern = new RegExp(
    `\\b(?:FROM|JOIN|UPDATE|INTO)\\s+(${identifierPattern})(?:\\s*\\.\\s*(${identifierPattern}))?(?:\\s+(?:AS\\s+)?(?!(?:JOIN|INNER|LEFT|RIGHT|FULL|CROSS|WHERE|ON|GROUP|ORDER|LIMIT|OFFSET|RETURNING|SET|UNION)\\b)(${identifierPattern}))?`, 'giu',
  );
  const references: Reference[] = [];
  for (const match of masked.matchAll(pattern)) {
    const [, first, second, alias] = match;
    const name = unquote(second ?? first);
    const candidates = objects.filter(object => canBrowse(object) && object.name === name);
    const object = second
      ? candidates.find(item => item.schema === unquote(first))
      : schema ? candidates.find(item => item.schema === schema) : candidates.length === 1 ? candidates[0] : undefined;
    if (object) references.push({ schema: object.schema, name, alias: alias && !keywords.has(alias.toUpperCase()) ? unquote(alias) : name });
    if (references.length >= 6) break;
  }
  return references;
}

export function sqlCompletion(sql: string, cursor: number, objects: DbObject[], schemas: string[], schema?: string, manual = false,
  references: Reference[] = [], columns: SuggestionColumn[] = []) {
  const tokenAtCursor = tokenize(sql).find(token => token.start < cursor && cursor <= token.end);
  if (tokenAtCursor && (tokenAtCursor.kind === 'comment' ||
    (tokenAtCursor.kind === 'string' && sql[tokenAtCursor.start] !== '"'))) return;
  const before = sql.slice(0, cursor);
  const fragment = tokenAtCursor?.kind === 'string'
    ? sql.slice(tokenAtCursor.start, cursor) : before.match(currentName)?.[0] ?? '';
  const start = cursor - fragment.length;
  const head = before.slice(0, start);
  const qualifier = head.match(nameAfterDot)?.[0].replace(/\s*\.\s*$/, '');
  const namespace = qualifier && unquote(qualifier);
  const relation = relationContext.test(head) || (!!qualifier && relationContext.test(head.slice(0, head.lastIndexOf(qualifier))));
  if (!fragment && !qualifier && !relation && !manual) return;
  const term = unquote(fragment).toLowerCase();
  const end = fragment.startsWith('"') && tokenAtCursor?.start === start
    ? tokenAtCursor.end : cursor + (sql.slice(cursor).match(followingName)?.[0].length ?? 0);
  const options: (Candidate & { score: number })[] = [];
  function add(option: Candidate, priority = 0) {
    const name = option.label.toLowerCase();
    let score = name === term ? 0 : name.startsWith(term) ? 1 : name.includes(term) ? 3 : -1;
    if (score < 0 && term.length >= 3) {
      let matched = 0;
      for (const letter of name) if (letter === term[matched]) matched++;
      if (matched === term.length) score = 5;
    }
    if (score >= 0) options.push({ ...option, score: score + priority });
  }
  if (!relation && !qualifier && !fragment.startsWith('"')) {
    for (const word of completionKeywords) add({ label: word, detail: '关键字', insert: word, category: 'keyword' });
  }
  const qualifiedColumn = !relation && references.some(item => item.alias === namespace);
  if (!relation) {
    for (const column of columns) {
      const related = references.some(ref => ref.schema === column.schema && ref.name === column.relation && (!namespace || ref.alias === namespace));
      if (!related) continue;
      add({ label: column.name, signature: column.type, detail: `${column.schema}.${column.relation}`, insert: quoteName(column.name), category: 'column' });
    }
  }
  if (!qualifiedColumn) for (const object of objects) {
    if (namespace && namespace !== object.schema) continue;
    const name = quoteName(object.name);
    if (canBrowse(object)) {
      add({ label: object.name, detail: `${object.schema} · ${kinds[object.kind]}`, category: 'relation',
        insert: namespace || object.schema === schema ? name : `${quoteName(object.schema)}.${name}` }, relation ? 0 : 2);
    } else if (!relation && object.kind === 'function' && (term || manual)) {
      const fn = namespace || object.schema === schema || object.schema === 'pg_catalog' ? name : `${quoteName(object.schema)}.${name}`;
      add({ label: object.name, signature: `(${object.identity})`, detail: object.schema, category: 'function',
        insert: sql.slice(end).trimStart().startsWith('(') ? fn : fn + '()' }, 1);
    }
  }
  if (!namespace) {
    for (const name of schemas) add({ label: name, detail: 'Schema', category: 'schema', insert: quoteName(name) + '.' }, 1);
  }
  options.sort((left, right) => left.score - right.score);
  const distinct = [...new Map(options.map(option => [`${option.insert}:${option.signature ?? ''}:${option.detail}`, option])).values()]
    .filter(option => option.insert !== sql.slice(start, end)).slice(0, 14);
  return distinct.length ? { start, end, term, options: distinct } : undefined;
}

export function Highlight({ sql }: { sql: string }) {
  let last = 0;
  return <>{tokenize(sql).map((token) => {
    const before = sql.slice(last, token.start);
    last = token.end;
    return <Fragment key={token.start}>{before}<span className={`pg-sql-${token.kind}`}>{sql.slice(token.start, token.end)}</span></Fragment>;
  })}{sql.slice(last)}{'\n'}</>;
}

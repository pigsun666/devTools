export const keywords = new Set(`SELECT FROM WHERE AS WITH RECURSIVE AND OR NOT NULL IS IN EXISTS ORDER BY ASC DESC
LIMIT OFFSET GROUP HAVING DISTINCT UNION ALL EXCEPT INTERSECT JOIN LEFT RIGHT OUTER INNER FULL CROSS ON
INSERT INTO VALUES RETURNING UPDATE SET DELETE CREATE TABLE VIEW MATERIALIZED FUNCTION PROCEDURE TYPE INDEX
PRIMARY KEY FOREIGN REFERENCES UNIQUE CHECK ALTER DROP ADD COLUMN CONSTRAINT DEFAULT TRUE FALSE CAST CASE WHEN
THEN ELSE END BEGIN COMMIT ROLLBACK EXPLAIN ANALYZE WINDOW OVER PARTITION USING LATERAL
DO TRUNCATE HAVING FETCH NEXT ROWS ONLY NULLS FIRST LAST BETWEEN ILIKE LIKE`.split(/\s+/));

interface Token {
  start: number;
  end: number;
  kind: 'comment' | 'string' | 'number' | 'keyword' | 'semicolon' | 'plain';
  unclosed?: boolean;
}

function* scan(sql: string): Generator<Token> {
  // The final alternative retains operators and punctuation for exact statement matching.
  const pattern = /\/\*|--[^\r\n]*|\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$|[eE]'|'|"|;|\d+(?:\.\d+)?|[\p{L}_][\p{L}\p{N}_$]*|[^ \t\r\n\f\v]/gu;
  if (sql.charCodeAt(0) === 0xfeff) pattern.lastIndex = 1;
  let match;
  while ((match = pattern.exec(sql))) {
    const value = match[0];
    const start = match.index;
    let kind: Token['kind'] = 'plain';
    if (value.startsWith('--')) kind = 'comment';
    else if (value === '/*') {
      kind = 'comment';
      let depth = 1;
      while (pattern.lastIndex < sql.length && depth > 0) {
        const marker = sql.slice(pattern.lastIndex, pattern.lastIndex + 2);
        if (marker === '/*') depth++;
        if (marker === '*/') depth--;
        pattern.lastIndex += marker === '/*' || marker === '*/' ? 2 : 1;
      }
      if (depth) {
        yield { start, end: sql.length, kind, unclosed: true };
        return;
      }
    } else if (value.length > 1 && value.startsWith('$')) {
      kind = 'string';
      const close = sql.indexOf(value, pattern.lastIndex);
      pattern.lastIndex = close < 0 ? sql.length : close + value.length;
    } else if (value.endsWith("'") || value === '"') {
      kind = 'string';
      const delimiter = value.at(-1);
      while (pattern.lastIndex < sql.length) {
        const char = sql[pattern.lastIndex++];
        if (char === '\\' && value.length === 2) pattern.lastIndex++;
        if (char === delimiter) {
          if (sql[pattern.lastIndex] !== delimiter) break;
          pattern.lastIndex++;
        }
      }
      pattern.lastIndex = Math.min(sql.length, pattern.lastIndex);
    } else if (value === ';') kind = 'semicolon';
    else if (/^\d/.test(value)) kind = 'number';
    else if (keywords.has(value.toUpperCase())) kind = 'keyword';
    yield { start, end: pattern.lastIndex, kind };
  }
}

export function tokenize(sql: string) {
  return [...scan(sql)];
}

const word = (value: string) => /^[A-Za-z_][A-Za-z_0-9$]*$/.test(value) ? value.toUpperCase() : '';

export function statementWords(sql: string): string[] {
  const words: string[] = [];
  for (const token of scan(sql)) {
    if (token.kind === 'comment' && !token.unclosed) continue;
    const value = sql.slice(token.start, token.end);
    words.push(word(value) || value);
  }
  return words;
}

interface Statement { text: string; line: number; keyword: string }

export function splitStatements(sql: string): Statement[] {
  const statements: Statement[] = [];
  let start = -1;
  let end = 0;
  let first: Token | undefined;
  let line = 1;
  let offset = 0;
  const finish = () => {
    if (first) {
      line += sql.slice(offset, first.start).match(/\r\n|[\r\n]/g)?.length ?? 0;
      offset = first.start;
      statements.push({ text: sql.slice(start, end), line, keyword: word(sql.slice(first.start, first.end)) });
    }
    start = -1;
    first = undefined;
  };
  for (const token of scan(sql)) {
    if (token.kind === 'semicolon') {
      finish();
      continue;
    }
    if (start < 0) start = token.start;
    end = token.end;
    if (token.kind !== 'comment' || token.unclosed) first ??= token;
  }
  finish();
  return statements;
}

export function statementRange(sql: string, cursor: number) {
  let start = 0;
  for (const token of scan(sql)) {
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
  return splitStatements(sql).length;
}

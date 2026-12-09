/**
 * Which SQL statements write, and to which tables (runtime read-only guard,
 * third review T3). Errs on the side of "writes": a statement it does not
 * recognise as a read is a write to the unknown table `*`, which no
 * declaration allows.
 */
export type SqlEffect =
  | { write: false }
  | { write: true; tables: string[]; verb: string };

/** Comments, string literals, dollar-quoted bodies and quoted identifiers' contents removed. */
export const stripSqlLiterals = (sql: string): string => {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
      out += ' ';
    } else if (c === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 2;
      out += ' ';
    } else if (c === "'") {
      // '' is an escaped quote; E'..' strings may also escape with \
      const escaped = /[eE]$/.test(out);
      i++;
      while (i < sql.length) {
        if (escaped && sql[i] === '\\') {
          i += 2;
        } else if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i++;
          break;
        } else {
          i++;
        }
      }
      out += "''";
    } else if (c === '"') {
      // quoted identifier: keep the name (table names are read from it)
      const end = sql.indexOf('"', i + 1);
      const name = sql.slice(i + 1, end < 0 ? sql.length : end);
      out += `"${name.replace(/[^\w.]/g, '_')}"`;
      i = end < 0 ? sql.length : end + 1;
    } else if (c === '$') {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (tag && !/[\w$]$/.test(out)) {
        // a dollar-quoted body is (in this code base) a function body of DO /
        // CREATE FUNCTION: drop only the tag, so its statements stay visible
        // to the write scan
        out += ' ';
        i += tag[0].length;
      } else {
        out += c;
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
};

const NAME = String.raw`("?[A-Za-z_][\w$]*"?(?:\s*\.\s*"?[A-Za-z_][\w$]*"?)?)`;

const unquote = (name: string) =>
  name
    .replace(/"/g, '')
    .replace(/\s+/g, '')
    .split('.')
    .pop()
    .toLowerCase();

/** Statements that change no rows (transaction control, session settings, reads). */
const NO_DATA_WRITE =
  /^(START\s+TRANSACTION|BEGIN|COMMIT|ROLLBACK|END|SAVEPOINT|RELEASE|SET|SHOW|RESET|DEALLOCATE|DISCARD)\b/i;

/** Functions that change state even inside a SELECT. */
const WRITING_FUNCTIONS =
  /\b(nextval|setval|pg_advisory_xact_lock|pg_advisory_lock|pg_try_advisory_lock|pg_try_advisory_xact_lock|pg_notify|lo_\w+|dblink\w*|pg_terminate_backend|pg_cancel_backend|set_config)\s*\(/i;

export const classifySql = (sql: string): SqlEffect => {
  const text = stripSqlLiterals(sql).trim().replace(/;\s*$/, '');
  if (text.length === 0) return { write: false };
  // several statements in one string: each is classified
  const parts = text.split(';').map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) {
    const tables = new Set<string>();
    const verbs: string[] = [];
    for (const p of parts) {
      const e = classifySql(p);
      if (e.write) {
        e.tables.forEach((t) => tables.add(t));
        verbs.push(e.verb);
      }
    }
    return tables.size
      ? { write: true, tables: [...tables], verb: verbs.join('+') }
      : { write: false };
  }
  if (NO_DATA_WRITE.test(text) && !/^SET\s+(ROLE|SESSION\s+AUTHORIZATION)\b/i.test(text)) {
    return { write: false };
  }
  const first = /^\(*\s*(\w+)/.exec(text)?.[1]?.toUpperCase() ?? '';
  const isRead =
    ['SELECT', 'WITH', 'VALUES', 'TABLE', 'EXPLAIN'].includes(first) &&
    !(first === 'EXPLAIN' && /^EXPLAIN\s*(\(\s*)?ANALY[SZ]E/i.test(text));

  const tables = new Set<string>();
  const verbs = new Set<string>();
  const scan = (re: RegExp, verb: string) => {
    for (const m of text.matchAll(re)) {
      tables.add(unquote(m[1]));
      verbs.add(verb);
    }
  };
  scan(new RegExp(String.raw`\bINSERT\s+INTO\s+${NAME}`, 'gi'), 'INSERT');
  // UPDATE t SET ..., but not ON CONFLICT DO UPDATE / FOR [NO KEY] UPDATE
  scan(
    new RegExp(String.raw`(?<!\bDO\s)(?<!\bFOR\s)(?<!\bKEY\s)\bUPDATE\s+(?:ONLY\s+)?${NAME}(?=\s+(?:AS\s+)?\w*\s*SET\b|\s+SET\b)`, 'gi'),
    'UPDATE',
  );
  scan(new RegExp(String.raw`\bDELETE\s+FROM\s+(?:ONLY\s+)?${NAME}`, 'gi'), 'DELETE');
  scan(new RegExp(String.raw`\bMERGE\s+INTO\s+${NAME}`, 'gi'), 'MERGE');
  scan(new RegExp(String.raw`\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?${NAME}`, 'gi'), 'TRUNCATE');
  scan(new RegExp(String.raw`\bREFRESH\s+MATERIALIZED\s+VIEW\s+(?:CONCURRENTLY\s+)?${NAME}`, 'gi'), 'REFRESH');
  scan(new RegExp(String.raw`\bCOPY\s+${NAME}\s+FROM\b`, 'gi'), 'COPY');
  scan(new RegExp(String.raw`\bSELECT\b[^;]*?\bINTO\s+(?:TEMP\w*\s+|UNLOGGED\s+)?(?:TABLE\s+)?${NAME}`, 'gi'), 'SELECT INTO');

  if (isRead && tables.size === 0) {
    if (WRITING_FUNCTIONS.test(text)) {
      return { write: true, tables: ['*'], verb: 'SELECT writing-function' };
    }
    return { write: false };
  }
  if (!isRead) {
    // DDL, CALL, DO, LOCK, NOTIFY, ...: unknown effect
    if (tables.size === 0 || !['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'REFRESH', 'COPY'].includes(first)) {
      tables.add('*');
      verbs.add(first || 'UNKNOWN');
    }
  }
  return { write: true, tables: [...tables], verb: [...verbs].join('+') };
};

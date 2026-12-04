import { parse } from 'libpg-query';
import { RULES, isRuleId, type RuleId, type RuleSetting, type Severity } from './rules.js';

export interface Finding {
  rule: RuleId | 'parse-error';
  severity: Severity;
  message: string;
  hint: string;
  file: string;
  line: number;
  column: number;
  /** First line of the offending statement, trimmed. */
  statement: string;
}

export interface LintOptions {
  file?: string;
  /** Override severities or turn rules off. */
  rules?: Partial<Record<RuleId, RuleSetting>>;
}

// libpg_query AST nodes are plain JSON. These helpers keep the walking code readable.
type Node = Record<string, unknown>;
const obj = (v: unknown): Node | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Node) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Unwraps `{ TypeName: {...} }` style nodes. */
function unwrap(node: unknown): [string, Node] | undefined {
  const o = obj(node);
  if (!o) return undefined;
  const [key] = Object.keys(o);
  if (!key) return undefined;
  const inner = obj(o[key]);
  return inner ? [key, inner] : undefined;
}

function relKey(relation: unknown): string {
  return (str(obj(relation)?.relname) ?? '').toLowerCase();
}

const VOLATILE_FUNCS = new Set([
  'random',
  'gen_random_uuid',
  'uuid_generate_v1',
  'uuid_generate_v1mc',
  'uuid_generate_v4',
  'clock_timestamp',
  'timeofday',
  'nextval',
]);
const SERIAL_TYPES = new Set(['serial', 'serial2', 'serial4', 'serial8', 'smallserial', 'bigserial']);

function callsVolatile(expr: unknown): boolean {
  if (Array.isArray(expr)) return expr.some(callsVolatile);
  const o = obj(expr);
  if (!o) return false;
  const fn = obj(o.FuncCall);
  if (fn) {
    const names = arr(fn.funcname).map((n) => str(obj(obj(n)?.String)?.sval) ?? '');
    if (VOLATILE_FUNCS.has((names[names.length - 1] ?? '').toLowerCase())) return true;
  }
  return Object.values(o).some(callsVolatile);
}

interface Directive {
  line: number;
  rules: Set<string>;
  trailing: boolean;
  file: boolean;
}

function parseDirectives(sql: string): Directive[] {
  const out: Directive[] = [];
  sql.split('\n').forEach((text, i) => {
    const m = /--\s*migration-guard:\s*(ignore-file|ignore)\s+([a-z0-9,\s-]+)/i.exec(text);
    if (!m) return;
    out.push({
      line: i + 1,
      rules: new Set((m[2] ?? '').split(/[\s,]+/).filter(Boolean).map((r) => r.toLowerCase())),
      trailing: text.slice(0, m.index).trim().length > 0,
      file: (m[1] ?? '').toLowerCase() === 'ignore-file',
    });
  });
  return out;
}

interface Located {
  stmt: Node;
  startLine: number;
  endLine: number;
  column: number;
  text: string;
}

/** libpg_query reports byte offsets. Convert them to line and column. */
function locate(sql: string, stmts: Array<{ stmt: Node; stmt_location?: number; stmt_len?: number }>): Located[] {
  const buf = Buffer.from(sql, 'utf8');
  const lineAt = (byte: number) => buf.subarray(0, byte).toString('utf8').split('\n').length;
  return stmts.map(({ stmt, stmt_location, stmt_len }) => {
    const start = stmt_location ?? 0;
    const end = stmt_len ? start + stmt_len : buf.length;
    const raw = buf.subarray(start, end).toString('utf8');
    // Skip leading whitespace and comments to find the first real token.
    let i = 0;
    for (;;) {
      while (i < raw.length && /\s/.test(raw[i] as string)) i++;
      if (raw.startsWith('--', i)) {
        const nl = raw.indexOf('\n', i);
        i = nl === -1 ? raw.length : nl + 1;
      } else if (raw.startsWith('/*', i)) {
        const close = raw.indexOf('*/', i + 2);
        i = close === -1 ? raw.length : close + 2;
      } else break;
    }
    const codeByte = start + Buffer.byteLength(raw.slice(0, i), 'utf8');
    const before = buf.subarray(0, codeByte).toString('utf8');
    const startLine = before.split('\n').length;
    const column = codeByte - Buffer.byteLength(before.slice(0, before.lastIndexOf('\n') + 1), 'utf8') + 1;
    const text = (raw.slice(i).split('\n')[0] ?? '').trim();
    return { stmt, startLine, endLine: lineAt(end), column, text };
  });
}

/** Lints one migration's SQL. Never throws on bad SQL: a parse error is returned as a finding. */
export async function lintSql(sql: string, options: LintOptions = {}): Promise<Finding[]> {
  const file = options.file ?? '<input>';
  if (sql.trim() === '') return [];
  let parsed: { stmts?: Array<{ stmt: Node; stmt_location?: number; stmt_len?: number }> };
  try {
    parsed = (await parse(sql)) as typeof parsed;
  } catch (error) {
    const e = error as { message?: string; sqlDetails?: { cursorPosition?: number } };
    const pos = e.sqlDetails?.cursorPosition;
    const line = pos === undefined ? 1 : sql.slice(0, pos).split('\n').length;
    return [
      {
        rule: 'parse-error',
        severity: 'error',
        message: `SQL does not parse: ${e.message ?? String(error)}`,
        hint: 'Fix the syntax. migration-guard uses the real Postgres parser.',
        file,
        line,
        column: 1,
        statement: '',
      },
    ];
  }

  const located = locate(sql, parsed.stmts ?? []);
  const directives = parseDirectives(sql);
  const fileIgnores = new Set(directives.filter((d) => d.file).flatMap((d) => [...d.rules]));
  const stmtIgnores = new Map<number, Set<string>>();
  for (const d of directives.filter((x) => !x.file)) {
    const idx = d.trailing
      ? located.findLastIndex((s) => s.startLine <= d.line)
      : located.findIndex((s) => s.startLine >= d.line);
    if (idx === -1) continue;
    const set = stmtIgnores.get(idx) ?? new Set<string>();
    d.rules.forEach((r) => set.add(r));
    stmtIgnores.set(idx, set);
  }

  const findings: Finding[] = [];
  const createdTables = new Set<string>();
  let inTransaction = false;
  let hasLockTimeout = false;
  let reportedLockTimeout = false;

  located.forEach((loc, idx) => {
    const report = (rule: RuleId) => {
      const setting = options.rules?.[rule] ?? RULES[rule].severity;
      if (setting === 'off') return;
      const ignored = stmtIgnores.get(idx);
      if (fileIgnores.has(rule) || fileIgnores.has('all') || ignored?.has(rule) || ignored?.has('all')) return;
      findings.push({
        rule,
        severity: setting,
        message: RULES[rule].title,
        hint: RULES[rule].hint,
        file,
        line: loc.startLine,
        column: loc.column,
        statement: loc.text,
      });
    };

    const node = unwrap(loc.stmt);
    if (!node) return;
    const [kind, s] = node;

    switch (kind) {
      case 'TransactionStmt': {
        const k = str(s.kind);
        if (k === 'TRANS_STMT_BEGIN' || k === 'TRANS_STMT_START') inTransaction = true;
        if (k === 'TRANS_STMT_COMMIT' || k === 'TRANS_STMT_ROLLBACK') inTransaction = false;
        break;
      }
      case 'VariableSetStmt':
        if (str(s.name) === 'lock_timeout') hasLockTimeout = true;
        break;
      case 'CreateStmt':
      case 'CreateTableAsStmt': {
        const rel = kind === 'CreateStmt' ? s.relation : obj(s.into)?.rel;
        createdTables.add(relKey(rel));
        break;
      }
      case 'DropdbStmt':
        report('drop-schema');
        break;
      case 'DropStmt': {
        const type = str(s.removeType);
        if (type === 'OBJECT_TABLE') {
          const names = arr(s.objects).map((o) => {
            const items = arr(obj(obj(o)?.List)?.items);
            return (str(obj(obj(items[items.length - 1])?.String)?.sval) ?? '').toLowerCase();
          });
          if (!names.every((n) => createdTables.has(n))) report('drop-table');
        } else if (type === 'OBJECT_SCHEMA') report('drop-schema');
        else if (type === 'OBJECT_INDEX') {
          if (!s.concurrent) report('drop-index-not-concurrently');
          else if (inTransaction) report('concurrently-in-transaction');
        }
        break;
      }
      case 'RenameStmt': {
        const type = str(s.renameType);
        if ((type === 'OBJECT_TABLE' || type === 'OBJECT_COLUMN') && !createdTables.has(relKey(s.relation))) report('rename');
        break;
      }
      case 'IndexStmt': {
        const isNew = createdTables.has(relKey(s.relation));
        if (!s.concurrent && !isNew) report('create-index-not-concurrently');
        if (s.concurrent && inTransaction) report('concurrently-in-transaction');
        break;
      }
      case 'TruncateStmt':
        report('truncate');
        break;
      case 'DeleteStmt':
        if (!s.whereClause && !createdTables.has(relKey(s.relation))) report('delete-without-where');
        break;
      case 'UpdateStmt':
        if (!s.whereClause && !createdTables.has(relKey(s.relation))) report('update-without-where');
        break;
      case 'AlterTableStmt': {
        if (str(s.objtype) !== 'OBJECT_TABLE') break;
        if (createdTables.has(relKey(s.relation))) break; // new tables are empty and unused
        if (!hasLockTimeout && !reportedLockTimeout) {
          reportedLockTimeout = true;
          report('missing-lock-timeout');
        }
        for (const c of arr(s.cmds)) {
          const cmd = obj(obj(c)?.AlterTableCmd);
          if (!cmd) continue;
          switch (str(cmd.subtype)) {
            case 'AT_DropColumn':
              report('drop-column');
              break;
            case 'AT_AlterColumnType':
              report('alter-column-type');
              break;
            case 'AT_SetNotNull':
              report('set-not-null');
              break;
            case 'AT_AddColumn': {
              const col = obj(obj(cmd.def)?.ColumnDef);
              if (!col) break;
              const constraints = arr(col.constraints).map((x) => obj(obj(x)?.Constraint) ?? {});
              const types = new Set(constraints.map((x) => str(x.contype)));
              const def = constraints.find((x) => x.contype === 'CONSTR_DEFAULT');
              const typeNames = arr(obj(col.typeName)?.names).map((n) => (str(obj(obj(n)?.String)?.sval) ?? '').toLowerCase());
              const isSerial = SERIAL_TYPES.has(typeNames[typeNames.length - 1] ?? '');
              const notNull = types.has('CONSTR_NOTNULL') || types.has('CONSTR_PRIMARY');
              const filled = !!def || isSerial || types.has('CONSTR_IDENTITY') || types.has('CONSTR_GENERATED');
              if (notNull && !filled) report('add-column-not-null-no-default');
              if ((def && callsVolatile(def.raw_expr)) || isSerial || types.has('CONSTR_IDENTITY') || types.has('CONSTR_GENERATED')) {
                report('add-column-volatile-default');
              }
              if (constraints.some((x) => x.contype === 'CONSTR_FOREIGN' && !x.skip_validation)) report('add-foreign-key-validated');
              if (types.has('CONSTR_UNIQUE') || types.has('CONSTR_PRIMARY')) report('add-unique-constraint');
              break;
            }
            case 'AT_AddConstraint': {
              const con = obj(obj(cmd.def)?.Constraint);
              if (!con) break;
              const type = str(con.contype);
              if (type === 'CONSTR_FOREIGN' && !con.skip_validation) report('add-foreign-key-validated');
              if (type === 'CONSTR_CHECK' && !con.skip_validation) report('add-check-validated');
              if ((type === 'CONSTR_UNIQUE' || type === 'CONSTR_PRIMARY') && !con.indexname) report('add-unique-constraint');
              break;
            }
          }
        }
        break;
      }
    }
  });

  return findings;
}

export function parseRuleSettings(input: Record<string, string>): Partial<Record<RuleId, RuleSetting>> {
  const out: Partial<Record<RuleId, RuleSetting>> = {};
  for (const [rule, setting] of Object.entries(input)) {
    if (!isRuleId(rule)) throw new Error(`Unknown rule "${rule}"`);
    if (setting !== 'error' && setting !== 'warning' && setting !== 'off') {
      throw new Error(`Rule "${rule}" must be "error", "warning" or "off"`);
    }
    out[rule] = setting;
  }
  return out;
}

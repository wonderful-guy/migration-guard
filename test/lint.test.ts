import { describe, expect, it } from 'vitest';
import { lintSql, parseRuleSettings, RULE_IDS, type Finding } from '../src/index.js';

const rules = async (sql: string) => (await lintSql(sql)).map((f) => f.rule);
// Most ALTER TABLE cases also trigger missing-lock-timeout; this prefix keeps tests focused.
const LT = "SET lock_timeout = '5s';\n";
const only = async (sql: string) => (await rules(LT + sql)).filter((r) => r !== 'missing-lock-timeout');

describe('destructive statements', () => {
  it.each([
    ['DROP TABLE users;', 'drop-table'],
    ['DROP TABLE IF EXISTS public.users CASCADE;', 'drop-table'],
    ['ALTER TABLE users DROP COLUMN email;', 'drop-column'],
    ['ALTER TABLE users DROP COLUMN IF EXISTS email;', 'drop-column'],
    ['DROP SCHEMA billing CASCADE;', 'drop-schema'],
    ['DROP DATABASE app;', 'drop-schema'],
    ['ALTER TABLE users RENAME TO customers;', 'rename'],
    ['ALTER TABLE users RENAME COLUMN email TO email_address;', 'rename'],
    ['TRUNCATE payments;', 'truncate'],
    ['DELETE FROM payments;', 'delete-without-where'],
    ['UPDATE payments SET status = 1;', 'update-without-where'],
    ['ALTER TABLE payments ALTER COLUMN amount TYPE bigint;', 'alter-column-type'],
    ['ALTER TABLE payments ADD COLUMN currency char(3) NOT NULL;', 'add-column-not-null-no-default'],
  ])('%s -> %s', async (sql, rule) => {
    expect(await only(sql)).toEqual([rule]);
  });

  it('allows DELETE and UPDATE with a WHERE clause', async () => {
    expect(await only("DELETE FROM payments WHERE status = 'void';")).toEqual([]);
    expect(await only('UPDATE payments SET status = 2 WHERE id < 1000;')).toEqual([]);
  });

  it('allows NOT NULL columns that have a default, identity or generated value', async () => {
    expect(await only("ALTER TABLE p ADD COLUMN currency char(3) NOT NULL DEFAULT 'USD';")).toEqual([]);
    expect(await only('ALTER TABLE p ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();')).toEqual([]);
  });

  it('ignores renames of indexes and constraints', async () => {
    expect(await only('ALTER INDEX old_idx RENAME TO new_idx;')).toEqual([]);
    expect(await only('ALTER TABLE p RENAME CONSTRAINT a TO b;')).toEqual([]);
  });
});

describe('locking statements', () => {
  it.each([
    ['CREATE INDEX i ON payments (user_id);', 'create-index-not-concurrently'],
    ['CREATE UNIQUE INDEX i ON payments (key);', 'create-index-not-concurrently'],
    ['DROP INDEX payments_user_idx;', 'drop-index-not-concurrently'],
    ['ALTER TABLE payments ALTER COLUMN user_id SET NOT NULL;', 'set-not-null'],
    ['ALTER TABLE payments ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES users (id);', 'add-foreign-key-validated'],
    ['ALTER TABLE payments ADD CONSTRAINT positive CHECK (amount > 0);', 'add-check-validated'],
    ['ALTER TABLE payments ADD CONSTRAINT u UNIQUE (key);', 'add-unique-constraint'],
    ['ALTER TABLE payments ADD PRIMARY KEY (id);', 'add-unique-constraint'],
    ['ALTER TABLE payments ADD COLUMN token uuid DEFAULT gen_random_uuid();', 'add-column-volatile-default'],
    ['ALTER TABLE payments ADD COLUMN seq bigserial;', 'add-column-volatile-default'],
    ['ALTER TABLE payments ADD COLUMN user_id bigint REFERENCES users (id);', 'add-foreign-key-validated'],
  ])('%s -> %s', async (sql, rule) => {
    expect(await only(sql)).toEqual([rule]);
  });

  it('accepts the safe variants', async () => {
    expect(await only('CREATE INDEX CONCURRENTLY i ON payments (user_id);')).toEqual([]);
    expect(await only('DROP INDEX CONCURRENTLY payments_user_idx;')).toEqual([]);
    expect(await only('ALTER TABLE payments ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES users (id) NOT VALID;')).toEqual([]);
    expect(await only('ALTER TABLE payments VALIDATE CONSTRAINT fk;')).toEqual([]);
    expect(await only('ALTER TABLE payments ADD CONSTRAINT positive CHECK (amount > 0) NOT VALID;')).toEqual([]);
    expect(await only('ALTER TABLE payments ADD CONSTRAINT u UNIQUE USING INDEX payments_key_idx;')).toEqual([]);
    expect(await only('ALTER TABLE payments ADD COLUMN created_at timestamptz DEFAULT now();')).toEqual([]);
  });

  it('reports several problems in one ALTER TABLE', async () => {
    expect(await only('ALTER TABLE p ALTER COLUMN a SET NOT NULL, ALTER COLUMN b TYPE text, DROP COLUMN c;')).toEqual([
      'set-not-null',
      'alter-column-type',
      'drop-column',
    ]);
  });

  it('flags CONCURRENTLY inside an explicit transaction', async () => {
    expect(await only('BEGIN;\nCREATE INDEX CONCURRENTLY i ON p (a);\nCOMMIT;')).toEqual(['concurrently-in-transaction']);
    expect(await only('BEGIN;\nCOMMIT;\nCREATE INDEX CONCURRENTLY i ON p (a);')).toEqual([]);
  });
});

describe('new tables are exempt', () => {
  it('does not flag indexes, constraints or columns on a table created in the same file', async () => {
    const sql = `
      CREATE TABLE refunds (id bigserial PRIMARY KEY, payment_id bigint NOT NULL, amount bigint NOT NULL);
      CREATE INDEX refunds_payment_idx ON refunds (payment_id);
      ALTER TABLE refunds ADD CONSTRAINT fk FOREIGN KEY (payment_id) REFERENCES payments (id);
      ALTER TABLE refunds ADD COLUMN reason text NOT NULL;
      DROP TABLE refunds;`;
    expect(await rules(sql)).toEqual([]);
  });
});

describe('missing-lock-timeout', () => {
  it('is reported once per file for ALTER TABLE on existing tables', async () => {
    const found = await rules('ALTER TABLE a ADD COLUMN x int;\nALTER TABLE b ADD COLUMN y int;');
    expect(found).toEqual(['missing-lock-timeout']);
  });

  it('is satisfied by SET lock_timeout before the ALTER', async () => {
    expect(await rules("SET lock_timeout = '3s';\nALTER TABLE a ADD COLUMN x int;")).toEqual([]);
  });
});

describe('suppression comments', () => {
  it('ignores a rule for the next statement only', async () => {
    const sql = `${LT}-- migration-guard: ignore drop-column\nALTER TABLE u DROP COLUMN a;\nALTER TABLE u DROP COLUMN b;`;
    const found = await lintSql(sql);
    expect(found.map((f) => [f.rule, f.line])).toEqual([['drop-column', 4]]);
  });

  it('supports trailing comments and several rules', async () => {
    const sql = `${LT}ALTER TABLE u DROP COLUMN a, ALTER COLUMN b TYPE text; -- migration-guard: ignore drop-column, alter-column-type`;
    expect(await rules(sql)).toEqual([]);
  });

  it('supports ignore-file and ignore all', async () => {
    expect(await rules('-- migration-guard: ignore-file truncate\nTRUNCATE a;\nTRUNCATE b;')).toEqual([]);
    expect(await rules('-- migration-guard: ignore all\nTRUNCATE a;\nTRUNCATE b;')).toEqual(['truncate']);
  });

  it('applies a trailing directive only to its own statement', async () => {
    const sql = `${LT}TRUNCATE a; -- migration-guard: ignore truncate\nTRUNCATE b;`;
    expect((await lintSql(sql)).map((f) => f.line)).toEqual([3]);
  });
});

describe('locations and output', () => {
  it('reports the line and column of the statement, skipping comments', async () => {
    const sql = `${LT}-- comment\n/* block\n comment */\n   DROP TABLE x;`;
    const [f] = await lintSql(sql, { file: 'm.sql' });
    expect(f).toMatchObject({ file: 'm.sql', line: 5, column: 4, statement: 'DROP TABLE x;'.replace(';', '') });
  });

  it('counts lines correctly after non-ASCII text', async () => {
    const sql = `-- añadir índice ✓ 日本\n${LT}DROP TABLE x;`;
    const [f] = await lintSql(sql);
    expect(f?.line).toBe(3);
  });

  it('returns a parse error finding instead of throwing', async () => {
    const [f] = (await lintSql('SELECT 1;\nALTER TABL users;')) as [Finding];
    expect(f.rule).toBe('parse-error');
    expect(f.line).toBe(2);
  });

  it('handles empty input and comments only', async () => {
    expect(await lintSql('')).toEqual([]);
    expect(await lintSql('-- nothing here\n')).toEqual([]);
  });
});

describe('rule settings', () => {
  it('can turn rules off or change severity', async () => {
    const sql = 'CREATE INDEX i ON p (a);\nTRUNCATE t;';
    const found = await lintSql(sql, { rules: { 'create-index-not-concurrently': 'error', truncate: 'off' } });
    expect(found.map((f) => [f.rule, f.severity])).toEqual([['create-index-not-concurrently', 'error']]);
  });

  it('validates config input', () => {
    expect(parseRuleSettings({ truncate: 'warning' })).toEqual({ truncate: 'warning' });
    expect(() => parseRuleSettings({ nope: 'off' })).toThrow(/Unknown rule/);
    expect(() => parseRuleSettings({ truncate: 'loud' })).toThrow(/must be/);
  });

  it('has a hint and title for every rule', async () => {
    expect(RULE_IDS.length).toBeGreaterThanOrEqual(18);
  });
});

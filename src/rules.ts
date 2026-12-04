export type Severity = 'error' | 'warning';
export type RuleSetting = Severity | 'off';

export interface RuleMeta {
  id: string;
  severity: Severity;
  title: string;
  /** What to do instead. Shown with every finding. */
  hint: string;
}

/** All rules with their default severity. Errors break running code or lose data; warnings take heavy locks. */
export const RULES = {
  'drop-table': {
    severity: 'error',
    title: 'DROP TABLE loses data',
    hint: 'Stop reading and writing the table in one deploy, then drop it in a later migration once you are sure.',
  },
  'drop-column': {
    severity: 'error',
    title: 'DROP COLUMN breaks code that still reads it and loses data',
    hint: 'Remove all uses of the column first (and ignore it in your ORM), deploy, then drop it in a later migration.',
  },
  'drop-schema': {
    severity: 'error',
    title: 'DROP SCHEMA or DROP DATABASE',
    hint: 'This should never be in an application migration.',
  },
  rename: {
    severity: 'error',
    title: 'Renaming a table or column breaks the running app during deploy',
    hint: 'Add the new name, write to both, backfill, switch reads, then drop the old one. Or use a view for the old name.',
  },
  'alter-column-type': {
    severity: 'error',
    title: 'Changing a column type rewrites the table under an ACCESS EXCLUSIVE lock',
    hint: 'Add a new column with the new type, backfill in batches, switch over, then drop the old column.',
  },
  'add-column-not-null-no-default': {
    severity: 'error',
    title: 'ADD COLUMN ... NOT NULL without a default fails on any table with rows',
    hint: 'Add it nullable or with a constant DEFAULT, backfill, then add the NOT NULL constraint.',
  },
  'add-column-volatile-default': {
    severity: 'warning',
    title: 'ADD COLUMN with a volatile default (or serial) rewrites the whole table',
    hint: 'Add the column without a default, set the default separately, and backfill existing rows in batches.',
  },
  'set-not-null': {
    severity: 'warning',
    title: 'SET NOT NULL scans the whole table under an ACCESS EXCLUSIVE lock',
    hint: 'Add CHECK (col IS NOT NULL) NOT VALID, VALIDATE CONSTRAINT it, then SET NOT NULL (Postgres 12+ skips the scan).',
  },
  'create-index-not-concurrently': {
    severity: 'warning',
    title: 'CREATE INDEX without CONCURRENTLY blocks writes to the table',
    hint: 'Use CREATE INDEX CONCURRENTLY, outside a transaction.',
  },
  'drop-index-not-concurrently': {
    severity: 'warning',
    title: 'DROP INDEX without CONCURRENTLY blocks reads and writes',
    hint: 'Use DROP INDEX CONCURRENTLY, outside a transaction.',
  },
  'add-foreign-key-validated': {
    severity: 'warning',
    title: 'Adding a FOREIGN KEY validates every row while locking both tables',
    hint: 'Add it with NOT VALID, then run ALTER TABLE ... VALIDATE CONSTRAINT in a separate migration.',
  },
  'add-check-validated': {
    severity: 'warning',
    title: 'Adding a CHECK constraint scans the table under an ACCESS EXCLUSIVE lock',
    hint: 'Add it with NOT VALID, then VALIDATE CONSTRAINT in a separate migration.',
  },
  'add-unique-constraint': {
    severity: 'warning',
    title: 'Adding a UNIQUE or PRIMARY KEY constraint builds an index while blocking writes',
    hint: 'CREATE UNIQUE INDEX CONCURRENTLY first, then ADD CONSTRAINT ... USING INDEX.',
  },
  truncate: {
    severity: 'error',
    title: 'TRUNCATE deletes every row',
    hint: 'If this is really intended, suppress it with a comment that says why.',
  },
  'delete-without-where': {
    severity: 'error',
    title: 'DELETE without WHERE deletes every row',
    hint: 'Add a WHERE clause, or suppress with a comment if it is intended.',
  },
  'update-without-where': {
    severity: 'error',
    title: 'UPDATE without WHERE rewrites every row in one long transaction',
    hint: 'Backfill in batches outside the migration, or add a WHERE clause.',
  },
  'concurrently-in-transaction': {
    severity: 'error',
    title: 'CONCURRENTLY cannot run inside a transaction block',
    hint: 'Move the concurrent index change to its own migration that is not wrapped in BEGIN/COMMIT.',
  },
  'missing-lock-timeout': {
    severity: 'warning',
    title: 'ALTER TABLE without a lock_timeout can queue behind a long query and block all traffic',
    hint: "Start the migration with SET lock_timeout = '5s'; and retry on timeout.",
  },
} as const satisfies Record<string, Omit<RuleMeta, 'id'>>;

export type RuleId = keyof typeof RULES;

export const RULE_IDS = Object.keys(RULES) as RuleId[];

export function isRuleId(value: string): value is RuleId {
  return Object.prototype.hasOwnProperty.call(RULES, value);
}

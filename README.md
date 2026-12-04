# migration-guard

[![CI](https://github.com/wonderful-guy/migration-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/wonderful-guy/migration-guard/actions/workflows/ci.yml)

A linter for Postgres migrations. It flags SQL that loses data, breaks the running app during a deploy, or takes locks that stop production traffic. Runs as a CLI or as a GitHub Action that annotates the pull request.

Most outages from migrations are not exotic. Someone adds a `NOT NULL` column, builds an index without `CONCURRENTLY`, or renames a column the old app version still reads. Code review misses these because the SQL looks fine. migration-guard parses each migration with the real Postgres parser (libpg_query) and checks every statement against rules for the known problem patterns, then tells you the safe way to do it.

## Install

```sh
npm install --save-dev github:wonderful-guy/migration-guard
```

(Not published to npm yet.) Node 20+. Works with any tool that writes plain `.sql` files: Prisma, node-pg-migrate, dbmate, Flyway, golang-migrate, Supabase, Rails structure dumps.

## Usage

```sh
npx migration-guard prisma/migrations
npx migration-guard migrations --since origin/main   # only files added or changed in this branch
```

Output for [examples/unsafe](examples/unsafe/20261201_add_payout_status.sql):

```
examples/unsafe/20261201_add_payout_status.sql
  2:1  error    add-column-not-null-no-default  ADD COLUMN ... NOT NULL without a default fails on any table with rows
      > ALTER TABLE payouts ADD COLUMN status text NOT NULL
      fix: Add it nullable or with a constant DEFAULT, backfill, then add the NOT NULL constraint.
  3:1  warning  create-index-not-concurrently  CREATE INDEX without CONCURRENTLY blocks writes to the table
      > CREATE INDEX payouts_status_idx ON payouts (status)
      fix: Use CREATE INDEX CONCURRENTLY, outside a transaction.
  4:1  error    alter-column-type  Changing a column type rewrites the table under an ACCESS EXCLUSIVE lock
  ...
4 error(s), 2 warning(s) in 1 file(s).
```

The same change done safely is in [examples/safe](examples/safe).

### GitHub Action

```yaml
# .github/workflows/migrations.yml
on: pull_request
jobs:
  migration-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: wonderful-guy/migration-guard@main
        with:
          paths: prisma/migrations
          since: origin/${{ github.base_ref }}
```

Findings show up as annotations on the changed lines. The job fails on errors by default (`fail-on: warning` to be stricter).

### In code

```ts
import { lintSql } from 'migration-guard';

const findings = await lintSql('ALTER TABLE users DROP COLUMN email;', { file: '042_cleanup.sql' });
// [{ rule: 'drop-column', severity: 'error', line: 1, column: 1, message: '...', hint: '...' }, ...]
```

## Rules

| Rule | Default | Catches |
|---|---|---|
| `drop-table` | error | `DROP TABLE` on an existing table |
| `drop-column` | error | `ALTER TABLE ... DROP COLUMN` |
| `drop-schema` | error | `DROP SCHEMA`, `DROP DATABASE` |
| `rename` | error | Renaming a table or column |
| `alter-column-type` | error | `ALTER COLUMN ... TYPE` (table rewrite) |
| `add-column-not-null-no-default` | error | `ADD COLUMN ... NOT NULL` with no default |
| `truncate` | error | `TRUNCATE` |
| `delete-without-where` | error | `DELETE` with no `WHERE` |
| `update-without-where` | error | `UPDATE` with no `WHERE` |
| `concurrently-in-transaction` | error | `CONCURRENTLY` inside `BEGIN ... COMMIT` |
| `add-column-volatile-default` | warning | `ADD COLUMN` with `gen_random_uuid()`, `random()`, serial, identity or stored generated column |
| `set-not-null` | warning | `ALTER COLUMN ... SET NOT NULL` |
| `create-index-not-concurrently` | warning | `CREATE INDEX` without `CONCURRENTLY` |
| `drop-index-not-concurrently` | warning | `DROP INDEX` without `CONCURRENTLY` |
| `add-foreign-key-validated` | warning | Foreign key without `NOT VALID` |
| `add-check-validated` | warning | `CHECK` constraint without `NOT VALID` |
| `add-unique-constraint` | warning | `UNIQUE` or `PRIMARY KEY` constraint not built from an existing index |
| `missing-lock-timeout` | warning | `ALTER TABLE` on an existing table with no `SET lock_timeout` first |

`npx migration-guard --list-rules` prints the same list.

Tables created earlier in the same file are skipped: they are empty and nothing uses them yet.

## Configuration

Turn rules off or change severity in `.migration-guard.json`:

```json
{
  "paths": ["db/migrations"],
  "rules": { "missing-lock-timeout": "off", "create-index-not-concurrently": "error" }
}
```

Suppress one finding with a comment, ideally with the reason:

```sql
-- Table is unused since v2.3, data exported to S3.
-- migration-guard: ignore drop-table
DROP TABLE legacy_payouts;

TRUNCATE import_staging; -- migration-guard: ignore truncate
```

`-- migration-guard: ignore-file <rule>` applies to the whole file. `all` matches every rule.

## Design notes

- **A real parser, not regexes.** libpg_query is the Postgres parser compiled to WebAssembly, so multi-line statements, comments, quoted identifiers and dollar-quoted function bodies are handled exactly like the server handles them. A migration that does not parse is reported as an error with its line.
- **Errors vs warnings.** Errors lose data or break the running app (the old version is still serving traffic during a deploy). Warnings take locks that are fine on a small table and painful on a big one. Teams with small tables can turn the lock rules off.
- **`--since` for existing projects.** Old migrations already ran, so linting them is noise. In CI, lint only what the branch adds.
- **Every finding has a fix.** The hint is the safe multi-step pattern (expand, backfill, contract), not just "don't".
- **What it does not know:** table sizes, whether a column is still read by code, or what your migration tool wraps in a transaction. It errs on the side of asking you to look.

## Tests

```sh
npm test
```

52 tests, covering each rule with its safe variant, suppression comments, line numbers after multi-byte characters, parse errors, and the CLI formats. CI also runs the action itself against the safe and unsafe examples.

## Run it locally

### macOS

Install Node 22 (`brew install node@22` or `nvm install 22`), then:

```sh
git clone https://github.com/wonderful-guy/migration-guard.git
cd migration-guard
npm install
npm test
npm run build && node dist/cli.js examples/unsafe
```

### Windows (PowerShell)

Install Node 22 (`winget install OpenJS.NodeJS.LTS`), then:

```powershell
git clone https://github.com/wonderful-guy/migration-guard.git
cd migration-guard
npm install
npm test
npm run build && node dist/cli.js examples/unsafe
```

### Linux

Install Node 22 (via [nvm](https://github.com/nvm-sh/nvm) or NodeSource), then:

```sh
git clone https://github.com/wonderful-guy/migration-guard.git
cd migration-guard
npm install
npm test
npm run build && node dist/cli.js examples/unsafe
```

## Author

Built by Roman Baranov. [LinkedIn](https://www.linkedin.com/in/deserwantus) · [Portfolio](https://wonderful-guy.github.io) · [GitHub](https://github.com/wonderful-guy)

## License

MIT © Roman Baranov

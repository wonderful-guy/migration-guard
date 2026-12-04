import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { collectSqlFiles, filesAddedSince } from './files.js';
import { lintSql, parseRuleSettings, type Finding } from './lint.js';
import { formatFindings, type Format } from './report.js';
import { RULES, RULE_IDS } from './rules.js';

const HELP = `Usage: migration-guard [paths...] [options]

Lints Postgres migration files for destructive and locking SQL.
Paths can be files or directories (searched for *.sql). Default: migrations

Options:
  --since <ref>        Only lint .sql files added or changed since this git ref (e.g. origin/main)
  --format <f>         text (default), json, or github (annotations for GitHub Actions)
  --fail-on <level>    error (default), warning, or none
  --config <file>      JSON config (default: .migration-guard.json if present)
  --list-rules         Print all rules and exit
  -h, --help           Show this help

Suppress a finding with a comment on the line before the statement:
  -- migration-guard: ignore drop-column
or for a whole file:
  -- migration-guard: ignore-file create-index-not-concurrently
`;

interface Config {
  paths?: string[];
  rules?: Record<string, string>;
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      since: { type: 'string' },
      format: { type: 'string', default: 'text' },
      'fail-on': { type: 'string', default: 'error' },
      config: { type: 'string' },
      'list-rules': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values['list-rules']) {
    for (const id of RULE_IDS) process.stdout.write(`${id.padEnd(32)} ${RULES[id].severity.padEnd(8)} ${RULES[id].title}\n`);
    return 0;
  }

  const format = values.format as Format;
  if (!['text', 'json', 'github'].includes(format)) throw new Error(`Unknown --format "${format}"`);
  const failOn = values['fail-on'];
  if (!['error', 'warning', 'none'].includes(failOn)) throw new Error(`Unknown --fail-on "${failOn}"`);

  const configPath = values.config ?? (existsSync('.migration-guard.json') ? '.migration-guard.json' : undefined);
  const config: Config = configPath ? (JSON.parse(readFileSync(configPath, 'utf8')) as Config) : {};
  const rules = parseRuleSettings(config.rules ?? {});
  const paths = positionals.length > 0 ? positionals : (config.paths ?? ['migrations']);

  const files = values.since ? filesAddedSince(values.since, paths) : collectSqlFiles(paths);
  const findings: Finding[] = [];
  for (const file of files) {
    findings.push(...(await lintSql(readFileSync(file, 'utf8'), { file, rules })));
  }

  const out = formatFindings(findings, format, files.length);
  if (out) process.stdout.write(`${out}\n`);

  const errors = findings.some((f) => f.severity === 'error');
  const warnings = findings.some((f) => f.severity === 'warning');
  if (failOn === 'error' && errors) return 1;
  if (failOn === 'warning' && (errors || warnings)) return 1;
  return 0;
}

import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/** Expands files and directories into a sorted list of .sql files. */
export function collectSqlFiles(paths: string[], cwd = process.cwd()): string[] {
  const out = new Set<string>();
  const walk = (p: string) => {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const entry of readdirSync(p)) {
        if (entry === 'node_modules' || entry.startsWith('.')) continue;
        walk(join(p, entry));
      }
    } else if (p.toLowerCase().endsWith('.sql')) {
      out.add(relative(cwd, resolve(cwd, p)) || p);
    }
  };
  for (const p of paths) walk(resolve(cwd, p));
  // Migration tools apply files in name order, so report them in that order too.
  return [...out].sort();
}

/**
 * Files added since a git ref, e.g. `origin/main`. Lets CI lint only the new
 * migrations in a pull request instead of the whole history.
 */
export function filesAddedSince(ref: string, paths: string[], cwd = process.cwd()): string[] {
  const output = execFileSync('git', ['diff', '--name-only', '--diff-filter=AM', `${ref}...HEAD`, '--', ...paths], {
    cwd,
    encoding: 'utf8',
  });
  return output
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.toLowerCase().endsWith('.sql'))
    .sort();
}

import type { Finding } from './lint.js';

export type Format = 'text' | 'json' | 'github';

function escapeData(s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function escapeProperty(s: string): string {
  return escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

export function formatFindings(findings: Finding[], format: Format, fileCount: number): string {
  if (format === 'json') return JSON.stringify({ files: fileCount, findings }, null, 2);

  if (format === 'github') {
    // GitHub Actions workflow commands become inline annotations on the PR diff.
    return findings
      .map(
        (f) =>
          `::${f.severity === 'error' ? 'error' : 'warning'} file=${escapeProperty(f.file)},line=${f.line},col=${f.column},title=${escapeProperty(
            `migration-guard ${f.rule}`,
          )}::${escapeData(`${f.message}. ${f.hint}`)}`,
      )
      .join('\n');
  }

  if (findings.length === 0) return `migration-guard: ${fileCount} file(s) checked, no problems found.`;
  const lines: string[] = [];
  let current = '';
  for (const f of findings) {
    if (f.file !== current) {
      current = f.file;
      lines.push('', f.file);
    }
    lines.push(`  ${f.line}:${f.column}  ${f.severity.padEnd(7)}  ${f.rule}  ${f.message}`);
    if (f.statement) lines.push(`      > ${f.statement.length > 100 ? `${f.statement.slice(0, 97)}...` : f.statement}`);
    lines.push(`      fix: ${f.hint}`);
  }
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.length - errors;
  lines.push('', `${errors} error(s), ${warnings} warning(s) in ${fileCount} file(s).`);
  return lines.join('\n').trimStart();
}

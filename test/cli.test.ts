import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectSqlFiles, formatFindings, lintSql } from '../src/index.js';
import { main } from '../src/run.js';

let out = '';
beforeEach(() => {
  out = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  });
});
afterEach(() => vi.restoreAllMocks());

const examples = join(__dirname, '..', 'examples');

describe('cli', () => {
  it('fails on the unsafe example and explains each problem', async () => {
    expect(await main([join(examples, 'unsafe')])).toBe(1);
    expect(out).toContain('add-column-not-null-no-default');
    expect(out).toContain('alter-column-type');
    expect(out).toContain('rename');
    expect(out).toContain('update-without-where');
    expect(out).toMatch(/fix: /);
  });

  it('passes the safe example', async () => {
    expect(await main([join(examples, 'safe')])).toBe(0);
    expect(out).toContain('2 file(s) checked, no problems found');
  });

  it('honors --fail-on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg-'));
    writeFileSync(join(dir, '001.sql'), "SET lock_timeout = '1s';\nCREATE INDEX i ON t (a);");
    expect(await main([dir])).toBe(0);
    expect(await main([dir, '--fail-on', 'warning'])).toBe(1);
    expect(await main([join(examples, 'unsafe'), '--fail-on', 'none'])).toBe(0);
  });

  it('prints JSON and GitHub annotations', async () => {
    await main([join(examples, 'unsafe'), '--format', 'json']);
    const parsed = JSON.parse(out) as { files: number; findings: unknown[] };
    expect(parsed.files).toBe(1);
    expect(parsed.findings.length).toBeGreaterThan(3);

    out = '';
    await main([join(examples, 'unsafe'), '--format', 'github']);
    expect(out).toMatch(/^::error file=.*20261201_add_payout_status\.sql,line=2,col=1,title=migration-guard add-column-not-null-no-default::/m);
  });

  it('lists rules and shows help', async () => {
    expect(await main(['--list-rules'])).toBe(0);
    expect(out).toContain('drop-column');
    out = '';
    expect(await main(['--help'])).toBe(0);
    expect(out).toContain('Usage: migration-guard');
  });

  it('rejects unknown options values', async () => {
    await expect(main(['--format', 'xml'])).rejects.toThrow(/format/);
  });
});

describe('helpers', () => {
  it('collects .sql files recursively in name order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg-'));
    writeFileSync(join(dir, '002_b.sql'), '');
    writeFileSync(join(dir, '001_a.sql'), '');
    writeFileSync(join(dir, 'notes.md'), '');
    const files = collectSqlFiles([dir], dir);
    expect(files).toEqual(['001_a.sql', '002_b.sql']);
  });

  it('escapes newlines and commas in GitHub annotations', async () => {
    const findings = await lintSql('TRUNCATE t;', { file: 'a,b.sql' });
    expect(formatFindings(findings, 'github', 1)).toContain('file=a%2Cb.sql');
  });
});

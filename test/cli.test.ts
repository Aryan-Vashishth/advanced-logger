import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PKG, USAGE, run } from '../src/cli';
import { BACKUP_DIR, listBackups } from '../src/configBackup';

let dir: string;
let file: string;
let out: string;
let err: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'advanced-logger-cli-'));
  file = path.join(dir, 'logger.config.ts');
  out = '';
  err = '';
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Runs the CLI in the temp folder, capturing stdout and stderr. */
function cli(...args: string[]): number {
  out = '';
  err = '';
  return run(args, dir, { out: (t) => void (out += t), err: (t) => void (err += t) });
}
const read = (): string => fs.readFileSync(file, 'utf8');
/** The file without its "Last modified by CLI" line. */
const body = (): string => read().replace(/^\/\/ Last modified by CLI: .*\r?\n/, '');

describe('cli: usage', () => {
  it('readsThePackageName', () => {
    expect(PKG).toBe('@void.01/advanced-logger');
    expect(USAGE).toContain(`npx ${PKG} <command>`);
  });

  it.each([[[]], [['--help']], [['-h']]])('%j_printsUsageToStdout_exit0', (args) => {
    expect(cli(...args)).toBe(0);
    expect(out).toContain('init');
    expect(out).toContain('backups');
    expect(out).toContain('restore <n>');
    expect(err).toBe('');
  });

  it.each([
    [['bogus']],
    [['init', 'extra']],
    [['backups', 'x']],
    [['restore']],
    [['restore', 'two']],
    [['restore', '-1']],
    [['restore', '1', '2']],
  ])('%j_isAnUnknownCommand_usageToStderr_exit1_noFilesTouched', (args) => {
    expect(cli(...args)).toBe(1);
    expect(err).toContain(`Unknown command: ${args.join(' ')}`);
    expect(err).toContain('Usage:');
    expect(out).toBe('');
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('cli: init', () => {
  it('noConfig_createsIt_printsTheNextStep_exit0', () => {
    expect(cli('init')).toBe(0);
    expect(out).toContain(`Created ${file}`);
    expect(out).toContain('Next: call initRun()');
    expect(read()).toMatch(/^\/\/ Last modified by CLI: .* \(init\)\nimport \{ defineConfig \} from '@void\.01\/advanced-logger';/);
    expect(read()).toContain('// ---- Common options ----');
    expect(read()).toContain('// ---- Advanced options ----');
    expect(fs.existsSync(path.join(dir, BACKUP_DIR))).toBe(false);
  });

  it('secondRun_saysUnchanged_noBackup_fileUntouched', () => {
    cli('init');
    const before = read();
    expect(cli('init')).toBe(0);
    expect(out).toContain('already lists every option');
    expect(out).not.toContain('Next:');
    expect(read()).toBe(before);
    expect(listBackups(dir)).toHaveLength(0);
  });

  it('existingConfig_addsMissing_backsUp_namesTheRestoreNumber', () => {
    fs.writeFileSync(file, `export default { level: 'debug' };\n`);
    expect(cli('init')).toBe(0);
    expect(out).toContain('Added ');
    expect(out).toContain('"restore 1" puts it back');
    expect(body()).toContain("level: 'debug'");
    expect(body()).toContain("console: true,");
    expect(listBackups(dir)).toHaveLength(1);
  });

  it('invalidJsonConfig_isRefused_stderr_exit1', () => {
    fs.writeFileSync(path.join(dir, 'logger.config.json'), '{ not json');
    expect(cli('init')).toBe(1);
    expect(err).toContain('not valid JSON');
    expect(out).toBe('');
    expect(fs.readFileSync(path.join(dir, 'logger.config.json'), 'utf8')).toBe('{ not json');
  });
});

describe('cli: backups', () => {
  it('none_saysSo_exit0', () => {
    expect(cli('backups')).toBe(0);
    expect(out).toContain('No backups');
  });

  it('listsThemNumbered_oldestFirst', () => {
    fs.writeFileSync(file, `export default { level: 'debug' };\n`);
    cli('init'); // backup 1: the original
    fs.writeFileSync(file, read().replace(/^ {2}attach: .*\n/m, ''));
    cli('init'); // backup 2: the file with attach removed
    expect(cli('backups')).toBe(0);
    const lines = out.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^ {2}1 {2}.* {2}logger\.config\.ts {2}\(oldest\)$/);
    expect(lines[1]).toMatch(/^ {2}2 {2}.* {2}logger\.config\.ts {2}\(newest\)$/);
  });
});

describe('cli: restore', () => {
  beforeEach(() => {
    fs.writeFileSync(file, `export default { level: 'debug' };\n`);
    cli('init'); // backup 1 holds the original; the file now lists every option
  });

  it('restoresTheBackup_stampsIt_backsUpWhatItReplaced_exit0', () => {
    expect(cli('restore', '1')).toBe(0);
    expect(out).toContain('Restored logger.config.ts from backup 1');
    expect(body()).toBe(`export default { level: 'debug' };\n`);
    expect(read()).toMatch(/^\/\/ Last modified by CLI: .* \(restore of backup 1, saved .*\)\n/);
    expect(listBackups(dir)).toHaveLength(2);
  });

  it('restoreTheNewest_undoesTheRestore', () => {
    const full = body();
    cli('restore', '1');
    expect(cli('restore', '2')).toBe(0);
    expect(body()).toBe(full);
  });

  it.each(['0', '2', '99'])('number %s out of range_stderr_exit1_fileUntouched', (n) => {
    const before = read();
    expect(cli('restore', n)).toBe(1);
    expect(err).toContain(`There is no backup ${n}. Choose 1 (oldest) to 1 (newest)`);
    expect(read()).toBe(before);
    expect(listBackups(dir)).toHaveLength(1);
  });

  it('noBackups_stderr_exit1', () => {
    fs.rmSync(path.join(dir, BACKUP_DIR), { recursive: true });
    expect(cli('restore', '1')).toBe(1);
    expect(err).toContain('No backups');
  });

  it('keepsFiveAcrossRepeatedRestores', () => {
    for (let i = 0; i < 6; i++) cli('restore', '1');
    expect(listBackups(dir)).toHaveLength(5);
  });
});

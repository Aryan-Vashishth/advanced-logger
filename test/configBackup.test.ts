import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BACKUP_DIR, KEEP, backupConfig, formatBackups, listBackups, restoreConfig } from '../src/configBackup';
import { init } from '../src/init';

const PKG = '@void.01/advanced-logger';
let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'advanced-logger-backup-'));
  file = path.join(dir, 'logger.config.ts');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The file without its "Last modified by CLI" line, which restore adds. */
const unstamp = (t: string): string => t.replace(/^\/\/ Last modified by CLI: .*\r?\n/m, '');
const read = (): string => unstamp(fs.readFileSync(file, 'utf8'));
/** Writes version v and backs it up, as if init had changed the file v times. */
const saveVersions = (count: number): void => {
  for (let v = 1; v <= count; v++) {
    fs.writeFileSync(file, `// v${v}\n`);
    backupConfig(file);
  }
};
const contents = (): string[] => listBackups(dir).map((b) => unstamp(fs.readFileSync(b.file, 'utf8')).trim());

describe('backupConfig', () => {
  it('numbersOldestFirst_andKeepsOnlyTheNewestFive', () => {
    saveVersions(7);
    expect(KEEP).toBe(5);
    expect(listBackups(dir).map((b) => b.n)).toEqual([1, 2, 3, 4, 5]);
    expect(contents()).toEqual(['// v3', '// v4', '// v5', '// v6', '// v7']);
  });

  it('folderIgnoresItselfInGit_andIsNotCountedAsABackup', () => {
    saveVersions(1);
    expect(fs.readFileSync(path.join(dir, BACKUP_DIR, '.gitignore'), 'utf8')).toContain('*');
    expect(listBackups(dir)).toHaveLength(1);
  });

  it('sameMillisecond_keepsBoth_inOrder', () => {
    saveVersions(3); // usually within one ms here; the -k suffix must still sort after the plain name
    expect(contents()).toEqual(['// v1', '// v2', '// v3']);
  });
});

describe('restoreConfig', () => {
  it('restoresTheChosenNumber_andBacksUpTheCurrentFileFirst', () => {
    saveVersions(5); // backups v1..v5
    fs.writeFileSync(file, '// current\n');
    const r = restoreConfig(dir, 2);
    expect(r.ok).toBe(true);
    expect(read()).toBe('// v2\n');
    // The current file became the newest backup; the oldest (v1) dropped out to keep five.
    expect(contents()).toEqual(['// v2', '// v3', '// v4', '// v5', '// current']);
  });

  it('restoringTheOldest_stillWorks_thoughItIsDroppedByTheBackupOfTheCurrentFile', () => {
    saveVersions(5);
    fs.writeFileSync(file, '// current\n');
    expect(restoreConfig(dir, 1).ok).toBe(true);
    expect(read()).toBe('// v1\n');
    expect(contents()).toEqual(['// v2', '// v3', '// v4', '// v5', '// current']);
  });

  it('stampsTheFile_withTimeAndWhichBackup_replacingAnEarlierStamp', () => {
    saveVersions(2);
    restoreConfig(dir, 1);
    restoreConfig(dir, 2);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toMatch(/^\/\/ Last modified by CLI: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(restore of backup 2, saved \d{4}-\d{2}-\d{2} [\d:]{8}\)\n/);
    expect(text.match(/Last modified by CLI/g)).toHaveLength(1);
  });

  it('jsonTarget_isRestoredAsIs_withoutAStamp', () => {
    const json = path.join(dir, 'logger.config.json');
    fs.writeFileSync(json, '{ "level": "debug" }');
    backupConfig(json);
    fs.writeFileSync(json, '{}');
    restoreConfig(dir, 1);
    expect(fs.readFileSync(json, 'utf8')).toBe('{ "level": "debug" }');
  });

  it('isUndoable_restoreTheNewestPutsTheReplacedFileBack', () => {
    saveVersions(3);
    fs.writeFileSync(file, '// mine\n');
    restoreConfig(dir, 1);
    expect(read()).toBe('// v1\n');
    restoreConfig(dir, listBackups(dir).length);
    expect(read()).toBe('// mine\n');
  });

  it('missingConfigFile_isRecreated_withoutAnExtraBackup', () => {
    saveVersions(2);
    fs.rmSync(file);
    expect(restoreConfig(dir, 1).ok).toBe(true);
    expect(read()).toBe('// v1\n');
    expect(listBackups(dir)).toHaveLength(2);
  });

  it.each([0, 4, 1.5])('numberOutOfRange_%s_changesNothing', (n) => {
    saveVersions(3);
    fs.writeFileSync(file, '// current\n');
    const r = restoreConfig(dir, n);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('1 (oldest) to 3 (newest)');
    expect(read()).toBe('// current\n');
    expect(listBackups(dir)).toHaveLength(3);
  });

  it('noBackups_saysSo', () => {
    expect(restoreConfig(dir, 1)).toMatchObject({ ok: false });
    expect(formatBackups(dir)).toContain('No backups');
  });
});

describe('init backs up before changing a file', () => {
  it('updated_backsUpThePreviousVersion_unchangedAndCreated_doNot', () => {
    expect(init(dir, PKG).action).toBe('created');
    expect(listBackups(dir)).toHaveLength(0);
    expect(init(dir, PKG).action).toBe('unchanged');
    expect(listBackups(dir)).toHaveLength(0);

    fs.writeFileSync(file, `export default { level: 'debug' };\n`);
    const o = init(dir, PKG);
    expect(o.action).toBe('updated');
    expect(o.message).toContain('"restore 1" puts it back');
    expect(contents()).toEqual([`export default { level: 'debug' };`]);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/^\/\/ Last modified by CLI: [\d-]{10} [\d:]{8} \(init\)\nexport default/);
  });

  it('created_andUpdatedAgain_haveOneStampLine', () => {
    init(dir, PKG);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/^\/\/ Last modified by CLI: .* \(init\)\nimport \{ defineConfig \}/);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^ {2}attach: .*\n/m, ''));
    expect(init(dir, PKG).action).toBe('updated');
    expect(fs.readFileSync(file, 'utf8').match(/Last modified by CLI/g)).toHaveLength(1);
  });

  it('json_isBackedUpToo', () => {
    const json = path.join(dir, 'logger.config.json');
    fs.writeFileSync(json, '{ "level": "debug" }');
    init(dir, PKG);
    expect(listBackups(dir).map((b) => b.target)).toEqual(['logger.config.json']);
    expect(restoreConfig(dir, 1).ok).toBe(true);
    expect(fs.readFileSync(json, 'utf8')).toBe('{ "level": "debug" }');
  });
});

describe('formatBackups', () => {
  it('listsNumbersTimesAndFiles_markingOldestAndNewest', () => {
    saveVersions(3);
    const lines = formatBackups(dir).split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^ {2}1 {2}\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} {2}logger\.config\.ts {2}\(oldest\)$/);
    expect(lines[2]).toMatch(/^ {2}3 .*\(newest\)$/);
  });
});

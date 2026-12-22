import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeAllFiles, config, configure, info, resetConfig, tableFilePath, traceFilePath } from '../src';
import { checkPatch, folderProblem } from '../src/configFile';
import { DEFAULT_FOLDERS } from '../src/config';

let tmp: string;
let stderr: string[];
const SAVED = { ...process.env };
const DAY = '2030-03-01';

beforeEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith('VOID_')) delete process.env[k];
  resetConfig();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'advanced-logger-folders-'));
  process.env.VOID_RUN_ID = 'current-run';
  process.env.VOID_RUN_DATE = DAY;
  configure({ logDir: tmp, ansi: false, console: false, githubAnnotations: false });
  stderr = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write);
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
});

afterEach(() => {
  vi.restoreAllMocks();
  closeAllFiles();
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) if (!(k in SAVED)) delete process.env[k];
  Object.assign(process.env, SAVED);
  resetConfig();
});

/** Every file under logDir, as forward-slash paths relative to it; a table's number (per process) shows as NNN. */
const tree = (): string[] =>
  (fs.readdirSync(tmp, { recursive: true }) as string[])
    .map((p) => p.split(path.sep).join('/'))
    .filter((p) => fs.statSync(path.join(tmp, p)).isFile())
    .map((p) => p.replace(/\/\d{3,}-/, '/NNN-'))
    .sort();

/** An old file at `rel` (forward slashes, under logDir), `ageDays` old. */
function seed(rel: string, ageDays: number): string {
  const file = path.join(tmp, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'old\n');
  const t = new Date(Date.now() - ageDays * 86_400_000);
  fs.utimesSync(file, t, t);
  return file;
}

describe('folders: defaults', () => {
  it('areTheLayoutOfEarlierReleases', () => {
    expect(config().folders).toEqual({
      debugTrace: 'debug-trace',
      partialTrace: 'partial-trace',
      fullTrace: 'full-trace',
      jsonl: 'jsonl',
      tables: 'attachments/{ext}',
    });
    info.table([{ a: 1 }], 'T');
    expect(tree()).toEqual([
      `${DAY}/attachments/csv/current-run-main/NNN-t.csv`,
      `${DAY}/attachments/json/current-run-main/NNN-t.json`,
      `${DAY}/debug-trace/DT-current-run-main.log`,
      `${DAY}/full-trace/FT-current-run-main.log`,
      `${DAY}/partial-trace/PT-current-run-main.log`,
    ]);
  });
});

describe('folders: where files go', () => {
  it('aTraceKind_goesToItsFolder_theFileNameStaysTheSame', () => {
    configure({ files: { debugTrace: false, fullTrace: false }, folders: { partialTrace: 'db-trace' } });
    info.log('x');
    expect(tree()).toEqual([`${DAY}/db-trace/PT-current-run-main.log`]);
    expect(traceFilePath(config(), 'partial-trace')).toBe(path.join(tmp, DAY, 'db-trace', 'PT-current-run-main.log'));
  });

  it('tables_extBecomesCsvOrJson_andEachParentLogKeepsItsFolder', () => {
    configure({ files: { debugTrace: false, partialTrace: false, fullTrace: false }, folders: { tables: 'attachments/{ext}/test' } });
    info.table([{ a: 1 }], 'Users');
    expect(tree()).toEqual([
      `${DAY}/attachments/csv/test/current-run-main/NNN-users.csv`,
      `${DAY}/attachments/json/test/current-run-main/NNN-users.json`,
    ]);
    expect(tableFilePath(config(), 'json', 'r-main/002-x')).toBe(path.join(tmp, DAY, 'attachments', 'json', 'test', 'r-main', '002-x.json'));
  });

  it('theTableFilesLine_namesTheFilesWhereTheyAre', () => {
    configure({ level: 'debug', files: { fullTrace: false, partialTrace: false }, folders: { tables: 'attachments/{ext}/db' } });
    info.table([{ a: 1 }], 'Rows');
    const debugTrace = fs.readFileSync(path.join(tmp, DAY, 'debug-trace', 'DT-current-run-main.log'), 'utf8');
    expect(debugTrace).toMatch(/TABLE FILES │ attachments\/csv\/db\/current-run-main\/\d{3}-rows\.csv \| attachments\/json\/db\/current-run-main\/\d{3}-rows\.json/);
  });

  it('severalLevels_backslashes_andDotParts_allWork', () => {
    configure({ files: { debugTrace: false, fullTrace: false, tables: false }, folders: { partialTrace: 'db\\traces/./partial' } });
    info.log('x');
    expect(tree()).toEqual([`${DAY}/db/traces/partial/PT-current-run-main.log`]);
  });

  it('tablesWithoutExt_putCsvAndJsonInOneFolder', () => {
    configure({ files: { debugTrace: false, partialTrace: false, fullTrace: false }, folders: { tables: 'tables' } });
    info.table([{ a: 1 }], 'T');
    expect(tree()).toEqual([`${DAY}/tables/current-run-main/NNN-t.csv`, `${DAY}/tables/current-run-main/NNN-t.json`]);
  });
});

describe('folders: checks', () => {
  it('folderProblem_refusesWhatWouldLeaveTheDateFolder_orHasPlaceholders', () => {
    for (const ok of ['db-trace', 'a/b', 'a\\b', '.', 'attachments/{ext}/db']) expect(folderProblem('tables', ok), ok).toBeUndefined();
    for (const bad of ['', '  ', '/abs', '\\abs', 'C:\\logs', 'c:rel', '../up', 'a/../../b', 'a\\..\\b']) {
      expect(folderProblem('partialTrace', bad), bad).toBeDefined();
    }
    expect(folderProblem('partialTrace', 'x/{ext}')).toMatch(/without placeholders/);
    expect(folderProblem('tables', '{date}/{ext}')).toMatch(/only placeholder is \{ext\} \(got \{date\}\)/);
    expect(folderProblem('tables', 'a{b')).toMatch(/got \{/);
    expect(folderProblem('jsonl', 3)).toBe('a non-empty string');
  });

  it('folderProblem_refusesNamesAFilesystemCannotCreate', () => {
    for (const ok of ['..trace', 'db.trace', 'a/./b', 'console', 'com', 'nul-x']) expect(folderProblem('partialTrace', ok), ok).toBeUndefined();
    for (const bad of ['a\u0000b', 'a\tb', 'ab:c', 'a*b', 'a?b', 'a<b', 'a>b', 'a|b', 'a"b']) {
      expect(folderProblem('partialTrace', bad), JSON.stringify(bad)).toMatch(/without control characters/);
    }
    for (const bad of ['a/ /b', '...', '.. ', 'trace.', 'trace ']) {
      expect(folderProblem('partialTrace', bad), JSON.stringify(bad)).toMatch(/do not end in a space or a dot/);
    }
    for (const bad of ['CON', 'a/nul', 'Com1', 'lpt9.log', 'aux/x']) expect(folderProblem('partialTrace', bad), bad).toMatch(/Windows reserves/);
  });

  it('checkPatch_keepsGoodEntries_namesEachBadOne', () => {
    const { patch, problems } = checkPatch({ folders: { partialTrace: 'db-trace', tables: '../x', nope: 'y', jsonl: undefined } }, 'test');
    expect(patch).toEqual({ folders: { partialTrace: 'db-trace' } });
    expect(problems.map((p) => p.key)).toEqual(['folders.tables', 'folders.nope']);
    expect(problems[0]!.message).toBe(`[advanced-logger] test: option 'folders.tables' must be a folder under the date folder, without '..' (got string "../x").`);
    expect(problems[1]!.message).toMatch(/unknown option 'folders\.nope'\. Valid entries: debugTrace, partialTrace, fullTrace, jsonl, tables\./);
    expect(checkPatch({ folders: 'db' }, 'test').problems[0]!.message).toMatch(/option 'folders' must be an object/);
  });

  it('configure_warnsAndSkipsABadEntry_theRestApplies', () => {
    configure({ folders: { partialTrace: 'db-trace', fullTrace: '/etc' } });
    expect(config().folders.partialTrace).toBe('db-trace');
    expect(config().folders.fullTrace).toBe('full-trace');
    expect(stderr.join('')).toMatch(/option 'folders\.fullTrace' must be a folder under the date folder, not an absolute path .* Skipped\./);
  });

  it('configureCallback_revertsOnlyTheBadEntry', () => {
    configure((c) => {
      c.folders.tables = 'attachments/{ext}/db';
      c.folders.debugTrace = '../out';
    });
    expect(config().folders.tables).toBe('attachments/{ext}/db');
    expect(config().folders.debugTrace).toBe('debug-trace');
    expect(stderr.join('')).toMatch(/'folders\.debugTrace' .* Reverted\./);
  });

  it('configureCallback_thatRemovesFoldersOrFiles_isReverted_andALaterPatchStillApplies', () => {
    configure((c) => {
      delete (c as Partial<typeof c>).folders;
      (c as { files?: unknown }).files = undefined;
    });
    expect(config().folders).toEqual(DEFAULT_FOLDERS);
    expect(config().files.partialTrace).toBe(true);
    expect(stderr.join('')).toMatch(/option 'folders' cannot be removed\. Reverted\./);
    expect(stderr.join('')).toMatch(/option 'files' cannot be removed\. Reverted\./);
    expect(() => configure({ folders: { tables: 'x/{ext}' }, files: { jsonl: true } })).not.toThrow();
    expect(config().folders.tables).toBe('x/{ext}');
    expect(config().files.jsonl).toBe(true);
  });

  it('aPartialPatch_keepsTheOtherFolders', () => {
    configure({ folders: { tables: 'attachments/{ext}/test' } });
    configure({ folders: { partialTrace: 'pt' } });
    expect(config().folders).toMatchObject({ tables: 'attachments/{ext}/test', partialTrace: 'pt', debugTrace: 'debug-trace' });
  });
});

describe('folders: retention looks only in its own folders', () => {
  /** Old files of another program sharing this logDir: default trace folders and tables under attachments/<ext>/test. */
  function seedTestRun(): string[] {
    return [
      seed('2030-01-01/partial-trace/PT-old-test-run-w0.log', 30),
      seed('2030-01-01/debug-trace/DT-old-test-run-w0.log', 30),
      seed('2030-01-01/full-trace/FT-old-test-run-w0.log', 30),
      seed('2030-01-01/attachments/csv/test/old-test-run-w0/001-users.csv', 30),
      seed('2030-01-01/attachments/json/test/old-test-run-w0/001-users.json', 30),
    ];
  }
  /** Old files of the db program: one trace kind in db-trace, tables under attachments/<ext>/db. */
  function seedDbRun(): string[] {
    return [
      seed('2030-01-01/db-trace/PT-old-db-run-main.log', 30),
      seed('2030-01-01/attachments/csv/db/old-db-run-main/001-rows.csv', 30),
      seed('2030-01-01/attachments/json/db/old-db-run-main/001-rows.json', 30),
    ];
  }

  it('aProgramWithMaxRuns1_deletesItsOwnOldRuns_andNoOneElses', () => {
    const others = seedTestRun();
    const mine = seedDbRun();
    configure({
      files: { debugTrace: false, fullTrace: false, partialTrace: true, tables: true },
      folders: { partialTrace: 'db-trace', tables: 'attachments/{ext}/db' },
      maxRuns: 1,
      recentRunMinutes: 0,
    });
    info.log('query');
    info.table([{ id: 1 }], 'rows');
    for (const f of mine) expect(fs.existsSync(f), f).toBe(false);
    for (const f of others) expect(fs.existsSync(f), f).toBe(true);
  });

  it('theOtherWayRound_tooAndDefaultTablesSkipGroupFolders', () => {
    const others = seedDbRun();
    const mine = seedTestRun();
    configure({ folders: { tables: 'attachments/{ext}/test' }, maxRuns: 1, recentRunMinutes: 0 });
    info.log('test');
    info.table([{ id: 1 }], 'users');
    for (const f of mine) expect(fs.existsSync(f), f).toBe(false);
    for (const f of others) expect(fs.existsSync(f), f).toBe(true);

    // The default tables folder (attachments/<ext>) holds the group folders db/ and test/; it never takes them for runs.
    closeAllFiles();
    const dbAgain = seedDbRun();
    configure({ folders: { tables: 'attachments/{ext}' } });
    info.table([{ id: 2 }], 'users');
    for (const f of dbAgain) expect(fs.existsSync(f), f).toBe(true);
  });
});

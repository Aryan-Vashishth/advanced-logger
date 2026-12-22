import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetConfig } from '../src';
import { FILE_KEYS, KEYS, checkPatch } from '../src/configFile';
import { FILE_OPTIONS, OPTIONS, addMissing, init, template } from '../src/init';

const PKG = '@void.01/advanced-logger';
const COMMON = OPTIONS.filter((o) => !o.advanced).map((o) => o.key);
const ADVANCED = OPTIONS.filter((o) => o.advanced).map((o) => o.key);

/** Compile a config file's text and run it, as the loader would: the default export, after defineConfig. */
function evaluate(source: string): Record<string, unknown> {
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod: { exports: Record<string, unknown> } = { exports: {} };
  const req = (id: string): unknown => (id === PKG ? { defineConfig: (c: unknown) => c } : require(id));
  new Function('module', 'exports', 'require', js)(mod, mod.exports, req);
  const value = (mod.exports.default ?? mod.exports) as unknown;
  return (typeof value === 'function' ? value(resetConfig()) : value) as Record<string, unknown>;
}

/** The text compiles without syntax errors, loads, and every value passes validation. */
function expectValid(source: string): Record<string, unknown> {
  const diags = ts.transpileModule(source, { reportDiagnostics: true }).diagnostics ?? [];
  expect(diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
  const value = evaluate(source);
  expect(checkPatch(value, 'test').problems).toEqual([]);
  return value;
}

/** Turns `// key: value,` lines into code (the explanation lines end in '.', so they stay comments). */
const uncomment = (text: string): string => text.replace(/^(\s*)\/\/ (\w+: .*,)$/gm, '$1$2');

/** The built-in defaults as plain values (Sets as arrays), to compare with what the template writes. */
function defaults(): Record<string, unknown> {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith('VOID_LOG_')) delete process.env[k];
  try {
    const cfg = resetConfig() as unknown as Record<string, unknown>;
    return Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, v instanceof Set ? [...v] : v]));
  } finally {
    Object.assign(process.env, saved);
    resetConfig();
  }
}

const VARTOPIA = `import { defineConfig } from '${PKG}';

// Worker and test prefixes on the console.
export default defineConfig({
  consoleWorker: true,
  consoleTest: true,

  infoLogsCharLimit: 200, // cut long INFO lines

  redactKeys: [
    'password',
    'otp',
  ],
});
`;

describe('option list', () => {
  it('coversEveryConfigKey_andEveryFilesEntry_onceEach', () => {
    expect(OPTIONS.map((o) => o.key).sort()).toEqual(Object.keys(KEYS).sort());
    expect(FILE_OPTIONS.map((o) => o.key).sort()).toEqual([...FILE_KEYS].sort());
  });
});

describe('template', () => {
  it('commonOptions_areSetToTheRealDefaults_advancedOnesAreCommentedOut', () => {
    const text = template(PKG);
    const value = expectValid(text);
    expect(Object.keys(value).sort()).toEqual([...COMMON].sort());
    const d = defaults();
    for (const key of COMMON) expect(value[key], key).toEqual(d[key]);
    for (const key of ADVANCED) expect(text).toMatch(new RegExp(`^  // ${key}: `, 'm'));
  });

  it('advancedOptions_uncommented_areTheRealDefaultsToo', () => {
    const value = expectValid(uncomment(template(PKG)));
    expect(Object.keys(value).sort()).toEqual(OPTIONS.map((o) => o.key).sort());
    const d = defaults();
    // ansi and githubAnnotations are detected at runtime, so their comment says so instead.
    for (const key of ADVANCED.filter((k) => k !== 'ansi' && k !== 'githubAnnotations')) expect(value[key], key).toEqual(d[key]);
  });

  it('labelsTheCommonAndAdvancedSections', () => {
    const text = template(PKG);
    expect(text).toContain('  // ---- Common options ----\n  // Set to their defaults. Change any value.\n');
    expect(text).toContain('  // ---- Advanced options ----\n');
    expect(text.indexOf('---- Common options')).toBeLessThan(text.indexOf('  level: '));
    expect(text.indexOf('---- Advanced options')).toBeLessThan(text.indexOf('  // ansi: '));
    expect(text.indexOf('---- Advanced options')).toBeGreaterThan(text.indexOf('  attach: '));
  });

  it('explainsEachOption_withItsDefault', () => {
    const text = template(PKG);
    expect(text).toContain(
      "  // Console, partial-trace and the report attachment show this level and above. debug-trace and full-trace always record every level. Type: 'debug' | 'info' | 'warn' | 'error' | 'off'. Default: 'info'.\n  level: 'info',",
    );
    expect(text).toContain('Default: detected from NO_COLOR, FORCE_COLOR, the terminal and CI.\n  // ansi: true,');
    expect(text).toContain('  // projectRoots: [process.cwd()],');
  });
});

describe('addMissing', () => {
  it('existingFile_keepsWhatIsThere_addsCommonAsDefaults_advancedAsComments', () => {
    const r = addMissing(VARTOPIA);
    expect(r.commentedOnly).toBe(false);
    expect(r.text.startsWith(VARTOPIA.slice(0, VARTOPIA.indexOf('});')))).toBe(true); // nothing before is touched
    const value = expectValid(r.text);
    expect(value.consoleWorker).toBe(true);
    expect(value.infoLogsCharLimit).toBe(200);
    expect(value.redactKeys).toEqual(['password', 'otp']);
    expect(value.level).toBe('info');
    expect(value.files).toEqual({ debugTrace: true, partialTrace: true, fullTrace: true, jsonl: false, tables: true });
    expect('ansi' in value).toBe(false);
    expect(r.text).toContain('  // ansi: true,');
    expect(r.text).toContain('  // ---- Advanced options ----');
    expect(r.added).toHaveLength(OPTIONS.length - 4);
  });

  it('foldersEntries_doNotCountAsFilesEntries', () => {
    const src = "export default {\n  files: { jsonl: true },\n  folders: { debugTrace: 'd', tables: 'attachments/{ext}/test' },\n};\n";
    const r = addMissing(src);
    expect(r.added).toEqual(expect.arrayContaining(['files.debugTrace', 'files.partialTrace', 'files.fullTrace', 'files.tables']));
    expect(r.added).not.toContain('files.jsonl');
    const value = expectValid(r.text);
    expect(value.files).toEqual({ debugTrace: true, partialTrace: true, fullTrace: true, jsonl: true, tables: true });
    expect(value.folders).toEqual({ debugTrace: 'd', tables: 'attachments/{ext}/test' });
  });

  it('runTwice_secondRunAddsNothing', () => {
    const once = addMissing(VARTOPIA);
    expect(addMissing(once.text)).toEqual({ text: once.text, added: [], commentedOnly: false });
  });

  it('lastPropertyWithoutComma_andTrailingComment_getsTheComma', () => {
    const r = addMissing(`export default {\n  level: 'debug' // loud\n};\n`);
    expect(r.text).toContain("level: 'debug', // loud");
    expect(expectValid(r.text).level).toBe('debug');
  });

  it('oneLineObject_works', () => {
    const value = expectValid(addMissing(`module.exports = { level: 'warn', console: false };`).text);
    expect(value.level).toBe('warn');
    expect(value.console).toBe(false);
  });

  it('partialFilesObject_getsItsMissingEntries', () => {
    const r = addMissing(`export default {\n  files: { jsonl: true },\n};\n`);
    expect(expectValid(r.text).files).toEqual({ debugTrace: true, partialTrace: true, fullTrace: true, jsonl: true, tables: true });
    expect(r.added).toContain('files.tables');
    expect(r.added).not.toContain('files');
  });

  it('commentedOutOption_countsAsMentioned', () => {
    expect(addMissing(`export default {\n  // level: 'debug',\n  console: true,\n};\n`).added).not.toContain('level');
  });

  it('crlfFile_staysCrlf', () => {
    const r = addMissing(VARTOPIA.replace(/\n/g, '\r\n'));
    expect(r.text.replace(/\r\n/g, '')).not.toContain('\n');
    expectValid(r.text);
  });

  it('functionWithReturnStatement_getsEverythingAsCommentsAboveTheExport_andStillLoads', () => {
    const src = `import { defineConfig } from '${PKG}';\n\nexport default defineConfig((cfg) => {\n  return { level: 'debug' };\n});\n`;
    const r = addMissing(src);
    expect(r.commentedOnly).toBe(true);
    expect(r.added).toContain('console');
    expect(r.text.endsWith(src.slice(src.indexOf('export default')))).toBe(true);
    expect(r.text).toContain('// console: true,');
    expect(r.text).toContain('// files: { debugTrace: true, partialTrace: true, fullTrace: true, jsonl: false, tables: true },');
    expect(r.text).toContain('// ---- Advanced options ----');
    expect(expectValid(r.text)).toEqual({ level: 'debug' });
    expect(addMissing(r.text).added).toEqual([]);
  });
});

describe('init command', () => {
  let dir: string;
  beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'advanced-logger-init-'))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('noConfig_createsLoggerConfigTs', () => {
    expect(init(dir, PKG).action).toBe('created');
    const text = fs.readFileSync(path.join(dir, 'logger.config.ts'), 'utf8');
    expect(text.replace(/^\/\/ Last modified by CLI: .*\n/, '')).toBe(template(PKG));
  });

  it('existingJs_isUpdatedInPlace_thenUnchanged', () => {
    const file = path.join(dir, 'logger.config.js');
    fs.writeFileSync(file, `module.exports = { level: 'debug' };\n`);
    expect(init(dir, PKG).action).toBe('updated');
    expect(fs.existsSync(path.join(dir, 'logger.config.ts'))).toBe(false);
    expect(init(dir, PKG).action).toBe('unchanged');
    expect(expectValid(fs.readFileSync(file, 'utf8')).level).toBe('debug');
  });

  it('json_getsTheCommonOptionsAsDefaults_namesTheAdvancedOnes_thenUnchanged', () => {
    const file = path.join(dir, 'logger.config.json');
    fs.writeFileSync(file, '{ "level": "debug", "files": { "jsonl": true } }');
    const o = init(dir, PKG);
    expect(o.action).toBe('updated');
    expect(o.message).toContain('ansi');
    const json = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(json.level).toBe('debug');
    expect(json.console).toBe(true);
    expect(json.files).toEqual({ jsonl: true, debugTrace: true, partialTrace: true, fullTrace: true, tables: true });
    expect('ansi' in json).toBe(false);
    expect(checkPatch(json, 'test').problems).toEqual([]);
    expect(init(dir, PKG).action).toBe('unchanged');
  });
});

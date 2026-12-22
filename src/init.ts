import * as fs from 'node:fs';
import * as path from 'node:path';
import { backupConfig, listBackups, withStamp } from './configBackup';
import { CONFIG_FILE_NAMES } from './configFile';

/**
 * `npx @void.01/advanced-logger init`: writes a logger.config.ts with the common options set to their defaults and
 * the advanced ones commented out (so the logger picks them, some detected at runtime), or adds the options an
 * existing config file does not mention yet. Text-based, so the user's formatting and comments are kept; nothing
 * already in the file is changed.
 */

interface Option {
  key: string;
  /** Allowed values, shown above the key with the default. */
  type: string;
  about: string;
  /** Commented out in the template: left that way, the logger picks the default. */
  advanced: boolean;
  /** The default, written as the value. */
  value?: unknown;
  /** Source text for a default that is not a plain value (`[process.cwd()]`). */
  raw?: string;
  /** Said instead of the value when the default is worked out at runtime. */
  detected?: string;
}

/**
 * Every top-level option, common ones first, in template order. test/init.test.ts checks the keys against
 * configFile's KEYS and the values against the built-in defaults.
 */
export const OPTIONS: Option[] = [
  { key: 'level', type: "'debug' | 'info' | 'warn' | 'error' | 'off'", value: 'info', advanced: false, about: 'Console, partial-trace and the report attachment show this level and above. debug-trace and full-trace always record every level.' },
  { key: 'console', type: 'boolean', value: true, advanced: false, about: 'Print log lines to the console.' },
  { key: 'consoleWorker', type: 'boolean', value: false, advanced: false, about: 'Prefix console lines with the worker (w0, w1, ...).' },
  { key: 'consoleTest', type: 'boolean', value: false, advanced: false, about: "Prefix console lines with the running test's title (max 40 chars)." },
  { key: 'infoLogsCharLimit', type: 'number, or null for no limit', value: null, advanced: false, about: 'INFO logs longer than this are cut on the console and in partial-trace; debug-trace keeps the full text.' },
  { key: 'logDir', type: 'string', value: './logs', advanced: false, about: 'Folder for trace files and table attachments.' },
  { key: 'files', type: 'booleans', advanced: false, about: 'Which files to write.' },
  { key: 'maxLogFiles', type: 'integer, or null to keep all', value: null, advanced: false, about: 'Keep the newest N trace files per kind.' },
  { key: 'maxRuns', type: 'integer, or null to keep all', value: null, advanced: false, about: 'Keep the files of the newest N runs.' },
  { key: 'redactKeys', type: 'string[]', value: ['password', 'passwd', 'secret', 'token', 'authorization', 'apikey', 'api_key'], advanced: false, about: 'Field keys whose values print as ***. Setting this replaces the defaults.' },
  { key: 'attach', type: "'on-failure' | 'always' | 'never'", value: 'on-failure', advanced: false, about: "When the Playwright fixture attaches the test's log to the report." },

  { key: 'ansi', type: 'boolean', value: true, detected: 'detected from NO_COLOR, FORCE_COLOR, the terminal and CI', advanced: true, about: 'Colors on or off. Off overrides fg and bg.' },
  { key: 'fg', type: 'boolean', value: true, advanced: true, about: 'Per-action text colors (needs ansi).' },
  { key: 'bg', type: 'boolean', value: true, advanced: true, about: 'Theme background color (needs ansi).' },
  { key: 'callerColor', type: 'boolean', value: false, advanced: true, about: 'Color the caller suffix separately on the console.' },
  { key: 'tsFormat', type: 'pattern string, or (date) => string', value: 'yyyy-MM-dd HH:mm:ss.SSS', advanced: true, about: 'Timestamp format.' },
  { key: 'segmentDivider', type: 'string', value: ' │ ', advanced: true, about: 'Separator between the parts of a line.' },
  { key: 'tableCellLimit', type: 'number', value: 40, advanced: true, about: 'Max characters per table cell, when tableCellLimitEnabled is true.' },
  { key: 'tableCellLimitEnabled', type: 'boolean', value: false, advanced: true, about: 'Cut table cells at tableCellLimit.' },
  { key: 'recentRunMinutes', type: 'number', value: 60, advanced: true, about: 'Never delete a run with a file changed in the last N minutes.' },
  { key: 'redactText', type: 'boolean', value: true, advanced: true, about: 'Mask key=value secrets inside message text.' },
  { key: 'suppressContains', type: 'string[]', value: ['node_modules', 'node:', '<anonymous>'], advanced: true, about: 'Stack frames containing any of these are left out of the caller and [CHAIN].' },
  { key: 'suppressMethodPrefixes', type: 'string[]', value: [], advanced: true, about: 'Stack frames whose method starts with any of these are left out.' },
  { key: 'includeOnlyPrefixes', type: 'string[], empty to keep all', value: [], advanced: true, about: 'When set, only frames from these paths or classes are kept.' },
  { key: 'projectRoots', type: 'string[]', raw: '[process.cwd()]', advanced: true, about: 'Frames under these folders form the [CHAIN] in full-trace.' },
  { key: 'githubAnnotations', type: 'boolean', value: false, detected: 'true under GitHub Actions, else false', advanced: true, about: 'Also print ::error:: / ::warning:: lines for GitHub.' },
  { key: 'folders', type: 'folder names under <logDir>/<date>/, {ext} = csv or json in tables', value: { debugTrace: 'debug-trace', partialTrace: 'partial-trace', fullTrace: 'full-trace', jsonl: 'jsonl', tables: 'attachments/{ext}' }, advanced: true, about: 'Where each kind of file goes. Retention looks only in these folders.' },
];

/** Entries of `files`, in template order. Always written as values: they are common, and none is detected. */
export const FILE_OPTIONS: Option[] = [
  { key: 'debugTrace', type: 'boolean', value: true, advanced: false, about: 'Every level, with the caller.' },
  { key: 'partialTrace', type: 'boolean', value: true, advanced: false, about: 'The lines visible at `level`.' },
  { key: 'fullTrace', type: 'boolean', value: true, advanced: false, about: 'Every level, with the [CHAIN].' },
  { key: 'jsonl', type: 'boolean', value: false, advanced: false, about: 'One JSON record per log call.' },
  { key: 'tables', type: 'boolean', value: true, advanced: false, about: 'A CSV and a JSON file for every logged table.' },
];

/** A value as TypeScript/JavaScript source, single-quoted. */
function literal(v: unknown): string {
  if (typeof v === 'string') return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  if (Array.isArray(v)) return `[${v.map(literal).join(', ')}]`;
  if (v !== null && typeof v === 'object') return `{ ${Object.entries(v).map(([k, x]) => `${k}: ${literal(x)}`).join(', ')} }`;
  return String(v);
}

const FILES_DEFAULT = Object.fromEntries(FILE_OPTIONS.map((o) => [o.key, o.value]));
const sourceOf = (o: Option): string => o.raw ?? literal(o.key === 'files' ? FILES_DEFAULT : o.value);
const describe = (o: Option): string => `// ${o.about} Type: ${o.type}. Default: ${o.detected ?? sourceOf(o)}.`;

/** The option's comment and its line; `commented` writes `// key: default,`, which the logger ignores. */
function optionLines(o: Option, indent: string, commented = o.advanced): string[] {
  if (o.key === 'files' && !commented) {
    const inner = indent + '  ';
    return [`${indent}${describe(o)}`, `${indent}files: {`, ...FILE_OPTIONS.flatMap((f) => optionLines(f, inner)), `${indent}},`];
  }
  return [`${indent}${describe(o)}`, `${indent}${commented ? '// ' : ''}${o.key}: ${sourceOf(o)},`];
}

const COMMON_HEADER = ['// ---- Common options ----', '// Set to their defaults. Change any value.'];
const ADVANCED_HEADER = [
  '// ---- Advanced options ----',
  '// Commented out, so the logger picks the default (some are detected at runtime). Uncomment one to change it.',
];

/** Common options under their header, then the advanced ones under theirs. `commented` comments out every line. */
function optionSection(options: Option[], indent: string, commented?: boolean): string[] {
  const common = options.filter((o) => !o.advanced);
  const advanced = options.filter((o) => o.advanced);
  const section = (header: string[], list: Option[]): string[] =>
    list.length === 0 ? [] : [...header.map((h) => indent + h), ...list.flatMap((o) => optionLines(o, indent, commented))];
  const first = section(COMMON_HEADER, common);
  const second = section(ADVANCED_HEADER, advanced);
  return [...first, ...(first.length && second.length ? [''] : []), ...second];
}

/** A new logger.config.ts importing defineConfig from `pkg`, without the stamp line (init adds it). */
export function template(pkg: string): string {
  return [
    `import { defineConfig } from '${pkg}';`,
    '',
    `// After upgrading, run \`npx ${pkg} init\` again to add options that are new.`,
    'export default defineConfig({',
    ...optionSection(OPTIONS, '  '),
    '});',
    '',
  ].join('\n');
}

// -- Adding missing options to an existing file -------------------------------

/** The key appears as a property (or a commented-out one): at a line start, or after `{` or `,`. */
const mentions = (text: string, key: string): boolean => new RegExp(`(^|[{,])\\s*(?://\\s*)?['"]?${key}['"]?\\s*:`, 'm').test(text);

/** The text of an object from just after its `{` (at `from`) to its matching `}`, skipping strings and comments. */
function objectBody(text: string, from: number): string {
  let depth = 1;
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c;
    } else if (c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      if (end < 0) break;
      i = end;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
    } else if (c === '{') {
      depth++;
    } else if (c === '}' && --depth === 0) {
      return text.slice(from, i);
    }
  }
  return text.slice(from);
}

/** A line up to its `//` comment, ignoring `//` inside quotes (URLs in strings). */
function codeOf(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '/' && line[i + 1] === '/') return line.slice(0, i);
  }
  return line;
}

/** Index of the last code character before `end`, skipping whitespace and line comments; -1 when none. */
function lastCodeChar(text: string, end: number): number {
  let i = end - 1;
  while (i >= 0) {
    const start = text.lastIndexOf('\n', i) + 1;
    const code = codeOf(text.slice(start, i + 1)).trimEnd();
    if (code.trim() !== '') return start + code.length - 1;
    i = start - 2;
  }
  return -1;
}

const indentOfLine = (text: string, at: number): string => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', at - 1) + 1))![0];

/**
 * Insert `lines` just before the `}` at `close`, adding a comma after the last property when it has none.
 * Returns the new text.
 */
function insertBefore(text: string, close: number, lines: string[]): string {
  const last = lastCodeChar(text, close);
  let out = text;
  if (last >= 0 && out[last] !== ',' && out[last] !== '{') {
    out = out.slice(0, last + 1) + ',' + out.slice(last + 1);
    close++;
  }
  const head = out.slice(0, close).replace(/[ \t]*$/, '');
  const closingIndent = out.slice(head.length, close);
  return `${head}${head.endsWith('\n') ? '' : '\n'}${lines.join('\n')}\n${closingIndent}${out.slice(close)}`;
}

export interface MergeResult {
  text: string;
  added: string[];
  /** True when the config is a function with a body: everything was added as comments above it. */
  commentedOnly: boolean;
}

/** Works on \n text and gives the file's own line ends back (Windows files stay CRLF). */
export function addMissing(source: string): MergeResult {
  const crlf = source.includes('\r\n');
  const result = addMissingLf(crlf ? source.replace(/\r\n/g, '\n') : source);
  return crlf ? { ...result, text: result.text.replace(/\n/g, '\r\n') } : result;
}

function addMissingLf(text: string): MergeResult {
  const missingTop = OPTIONS.filter((o) => !mentions(text, o.key));
  const filesAt = /files\s*:\s*\{/.exec(text);
  // Only inside the files object: folders uses the same entry names.
  const filesBody = filesAt ? objectBody(text, filesAt.index + filesAt[0].length) : '';
  const missingFiles = filesAt ? FILE_OPTIONS.filter((o) => !mentions(filesBody, o.key)) : [];
  const added = [...missingTop.map((o) => o.key), ...missingFiles.map((o) => `files.${o.key}`)];
  if (added.length === 0) return { text, added, commentedOnly: false };

  // The exported object closes at the file's last `}`. A function with a block body ends `...; }` instead: there
  // is no object to put values in, but comments are safe anywhere, so the options go above the export as comments.
  const close = text.lastIndexOf('}');
  if (close < 0 || text[lastCodeChar(text, close)] === ';') {
    const exportAt = /^.*(?:export\s+default|module\.exports)/m.exec(text);
    const at = exportAt ? exportAt.index : 0;
    const lines = [
      '// Added by advanced-logger init: options this config does not set. To use one, put it in the object the',
      '// function returns. Left out, each uses the default shown.',
      ...optionSection(missingTop, '', true),
      ...missingFiles.flatMap((o) => optionLines(o, '', true)),
      '',
    ];
    return { text: text.slice(0, at) + lines.join('\n') + '\n' + text.slice(at), added, commentedOnly: true };
  }

  let out = text;
  // Top-level options first: they go at the end, so the files insertion point (earlier in the text) does not move.
  if (missingTop.length > 0) {
    const indent = indentOfLine(out, lastCodeChar(out, close)) || '  ';
    out = insertBefore(out, close, [`${indent}// Added by advanced-logger init: options this file did not mention.`, ...optionSection(missingTop, indent)]);
  }
  if (missingFiles.length > 0) {
    const open = /files\s*:\s*\{/.exec(out)!;
    const at = open.index + open[0].length;
    const inner = indentOfLine(out, open.index) + '  ';
    const lines = missingFiles.flatMap((o) => optionLines(o, inner));
    // After the `{`: each line ends in a comma, so whatever followed stays valid.
    out = `${out.slice(0, at)}\n${lines.join('\n')}${out[at] === '\n' ? '' : '\n' + inner}${out.slice(at)}`;
  }
  return { text: out, added, commentedOnly: false };
}

// -- Command -----------------------------------------------------------------

/** What init did, for the CLI to print. */
export interface InitOutcome {
  /** The config file created, updated or looked at. */
  file: string;
  /** 'refused': the file could not be read as a config (invalid JSON) and was left as is; the CLI exits 1. */
  action: 'created' | 'updated' | 'unchanged' | 'refused';
  /** Options added, `files.<entry>` for an entry of `files`. */
  added: string[];
  message: string;
}

/**
 * JSON has no comments, so only the common options can be added, as their default values. The advanced ones are
 * left out, which is the same as commented out: the logger picks their defaults.
 */
function initJson(file: string): InitOutcome {
  const name = path.basename(file);
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    return { file, action: 'refused', added: [], message: `${name} was left as is: it is not valid JSON (${(err as Error).message}).` };
  }
  const added: string[] = [];
  for (const o of OPTIONS.filter((x) => !x.advanced && !(x.key in json))) {
    json[o.key] = o.key === 'files' ? { ...FILES_DEFAULT } : o.value;
    added.push(o.key);
  }
  const files = json.files as Record<string, unknown>;
  for (const o of FILE_OPTIONS.filter((x) => !added.includes('files') && !(x.key in files))) {
    files[o.key] = o.value;
    added.push(`files.${o.key}`);
  }
  const unset = OPTIONS.filter((o) => o.advanced && !(o.key in json)).map((o) => o.key);
  const advancedNote = unset.length ? ` JSON has no comments, so the advanced options are not listed; left out, they use their defaults: ${unset.join(', ')}.` : '';
  if (added.length === 0) return { file, action: 'unchanged', added, message: `${name} already sets every common option.${advancedNote}` };
  backupConfig(file);
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n');
  return { file, action: 'updated', added, message: `Added ${added.length} common option(s) to ${name}, set to their defaults: ${added.join(', ')}.${advancedNote}${backedUp(file)}` };
}

/** Tells the user where the previous version went and how to get it back. */
function backedUp(file: string): string {
  const n = listBackups(path.dirname(file)).length;
  return ` The previous version is backup ${n} (the newest); "restore ${n}" puts it back.`;
}

/**
 * Creates `dir`/logger.config.ts from the template, stamped, or adds the missing options to the first existing
 * config file (CONFIG_FILE_NAMES order), backing it up first. Never removes or rewrites what the file has.
 */
export function init(dir: string, pkg: string): InitOutcome {
  const existing = CONFIG_FILE_NAMES.map((n) => path.join(dir, n)).find((f) => fs.existsSync(f));
  if (!existing) {
    const file = path.join(dir, 'logger.config.ts');
    fs.writeFileSync(file, withStamp(template(pkg), 'init'));
    return { file, action: 'created', added: [], message: `Created ${file}: common options set to their defaults, advanced ones commented out (the logger picks those).` };
  }
  if (existing.endsWith('.json')) return initJson(existing);
  const name = path.basename(existing);
  const result = addMissing(fs.readFileSync(existing, 'utf8'));
  if (result.added.length === 0) return { file: existing, action: 'unchanged', added: [], message: `${name} already lists every option.` };
  backupConfig(existing);
  fs.writeFileSync(existing, withStamp(result.text, 'init'));
  const how = result.commentedOnly
    ? 'as comments above the export (the config is a function, so they could not go in its object)'
    : 'common ones set to their defaults, advanced ones commented out';
  return {
    file: existing,
    action: 'updated',
    added: result.added,
    message: `Added ${result.added.length} missing option(s) to ${name}, ${how}: ${result.added.join(', ')}.${backedUp(existing)}`,
  };
}

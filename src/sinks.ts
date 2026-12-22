import * as fs from 'node:fs';
import * as path from 'node:path';
import { stripAnsi } from './ansi';
import { maskText } from './redact';
import { DEFAULT_FOLDERS, type FileFolders, type LogConfig, LINE_BREAKS, LINE_BREAKS_NO_G, getRun, levelEnabled, runIdMissing, warnOnce, workerLabel } from './config';
import { CALLER_FG, type LevelName, type LogIntent, THEME_RESET } from './theme';

/** One log call. Sinks render it however they need. */
export interface LogEvent {
  time: Date;
  /** Pre-formatted timestamp. */
  ts: string;
  level: LevelName;
  /** null for pre-colored calls such as table(). */
  intent: LogIntent | null;
  label: string;
  /** Full message, may be multi-line. */
  message: string;
  /** Resolved theme style (intentFg + levelBg, per the fg/bg toggles; '' when none). Ignored when ANSI is off. */
  color: string;
  /** Plain "Callee <- Caller" text, empty when unresolved. */
  caller: string;
  /** Plain in-project chain, empty when unresolved. */
  chain: string;
  worker: string;
  /** Full test path ("file > describe > title"), as recorded in jsonl. */
  test?: string;
  /** Short test label for the console (the test's own title). */
  testTitle?: string;
  /** Set on a rendered table's event: its rows as data, for the CSV/JSON attachment sink and custom sinks. */
  table?: TableData;
  /** Set on the events of an infoLogsCharLimit cut, so the trace files can treat them differently (see Truncation). */
  truncation?: Truncation;
}

/**
 * One over-limit INFO log becomes three events. full-trace and the other sinks write all three. partial-trace and
 * debug-trace skip the per-log WARN and instead write `notice` once per file (and limit); debug-trace also writes the
 * cut line with its full text and skips the DEBUG copy.
 */
export interface Truncation {
  /** 'cut': the shortened INFO line. 'warn': its per-log WARN. 'copy': the full-text DEBUG copy. */
  part: 'cut' | 'warn' | 'copy';
  limit: number;
  /** On 'cut': the original, untruncated message. */
  full?: string;
  /** On 'cut': the one-time WARN text for partial-trace and debug-trace. */
  notice?: string;
}

/** A rendered table as data. Values are already redacted by key (at any depth); never truncated. */
export interface TableData {
  title?: string;
  /** Column order, as rendered. */
  headers: string[];
  rows: Array<Record<string, unknown>>;
  /** Attachment path under attachments/<csv|json>/, without extension: `<runId>-<worker>/<NNN>-<heading>`. Undefined when files.tables is off. */
  file?: string;
  /** The caller's own facts about the table (table(rows, title, { meta })), written to its JSON file only. Redacted like the rows. */
  meta?: Record<string, unknown>;
}

/** Where a table's attachments were written: absolute paths. */
export interface TableFiles {
  csv: string;
  json: string;
}

export interface Sink {
  /** Cheap check run before any stack capture; return false to skip the event entirely. */
  accepts(level: LevelName, cfg: LogConfig): boolean;
  write(ev: LogEvent, cfg: LogConfig): void;
}

const SPLIT_LINES = LINE_BREAKS_NO_G;
export const splitLines = (m: string): string[] => m.split(SPLIT_LINES);

const body = (ev: LogEvent, cfg: LogConfig, line: string): string =>
  ev.ts + cfg.segmentDivider + ev.label + cfg.segmentDivider + line;

// -- Console -----------------------------------------------------------------

function githubCommand(ev: LogEvent): 'error' | 'warning' | null {
  if (ev.level === 'ERROR' || ev.intent === 'ALERT') return 'error';
  if (ev.level === 'WARN') return 'warning';
  return null;
}

const escapeGithub = (t: string): string => t.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

export const TEST_TAG_MAX = 40;

/** The opt-in "w1 │ test title │ " console prefix. The worker part matches the trace files' prefix. */
function consolePrefix(ev: LogEvent, cfg: LogConfig): string {
  let p = cfg.consoleWorker ? `${ev.worker} │ ` : '';
  if (cfg.consoleTest && ev.testTitle) {
    const t = ev.testTitle.replace(LINE_BREAKS, ' ');
    p += (t.length > TEST_TAG_MAX ? t.slice(0, TEST_TAG_MAX - 3) + '...' : t) + ' │ ';
  }
  return p;
}

export const consoleSink: Sink = {
  accepts: (level, cfg) => cfg.console && levelEnabled(cfg.level, level),
  write(ev, cfg) {
    const div = cfg.segmentDivider;
    const showCaller = levelEnabled(cfg.level, 'DEBUG');
    const callerText = showCaller ? ev.caller : '';
    const lines = splitLines(ev.message);
    const prefix = consolePrefix(ev, cfg);
    const out: string[] = [];
    lines.forEach((line, i) => {
      const b = prefix + body(ev, cfg, line);
      const first = i === 0 && callerText !== '';
      let text: string;
      if (cfg.ansi) {
        // ev.color is '' when fg and bg are both off: leave the body bare rather than emit a lone reset.
        const wrap = (s: string): string => (ev.color ? ev.color + s + THEME_RESET : s);
        // callerColor is its own opt-in and is not gated by fg/bg (only ansi=false silences it).
        text =
          first && cfg.callerColor
            ? wrap(b) + div + CALLER_FG + callerText + THEME_RESET
            : wrap(b + (first ? div + callerText : ''));
      } else {
        text = b + (first ? div + callerText : '');
      }
      out.push(text);
      if (cfg.githubAnnotations) {
        const cmd = githubCommand(ev);
        const plain = prefix + ev.ts + div + line;
        if (cmd && plain.trim() !== '') out.push(`::${cmd}::${escapeGithub(plain)}`);
      }
    });
    process.stdout.write(out.join('\n') + '\n');
  },
};

// -- Files -------------------------------------------------------------------

type FileKind = 'debug-trace' | 'partial-trace' | 'full-trace';

/** File name prefix per kind. The folder already names the kind, so the file name is short: `FT-<runId>-<worker>.log`. */
const FILE_PREFIX: Record<FileKind | 'jsonl', string> = { 'partial-trace': 'PT', 'debug-trace': 'DT', 'full-trace': 'FT', jsonl: 'JL' };

const FD_CACHE = new Map<string, number>();

function fdFor(file: string): number {
  let fd = FD_CACHE.get(file);
  if (fd === undefined) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fd = fs.openSync(file, 'a');
    FD_CACHE.set(file, fd);
  }
  return fd;
}

/** Synchronous append: nothing is buffered, so a crashing worker loses no lines. */
function appendSync(file: string, text: string): void {
  fs.writeSync(fdFor(file), text);
}

/** Trace kinds already pruned by this process (once per kind, at its first write). */
const PRUNED = new Set<string>();


let RUN_ID_WARNED = false;

/** One stderr warning per process when a Playwright worker has no shared run id (initRun() was never called). */
function warnIfRunIdMissing(): void {
  if (RUN_ID_WARNED || !runIdMissing()) return;
  RUN_ID_WARNED = true;
  process.stderr.write(
    `[advanced-logger] ${workerLabel()}: VOID_RUN_ID is not set, so this worker's log files use their own run id ` +
      'and log retention is off in this process. Call initRun() from your Playwright globalSetup.\n',
  );
}

/**
 * Retention per trace kind, across date folders: `maxLogFiles` keeps the newest N files by mtime, `maxRuns` keeps
 * the newest N runs whole (a run is dated by its newest file). Both may be set; a file goes if either says so.
 * Never deleted: the current run's files (parallel workers share one run id), and any run with a file modified in
 * the last `recentRunMinutes` (0 = no such guard). So neither limit is a hard cap. Skipped entirely in a worker without a shared run id,
 * since its siblings' live files would look like an older run. Only files named like this logger's own output are
 * touched. Best effort: errors never reach the caller.
 */
type PruneKind = FileKind | 'jsonl' | 'table-csv' | 'table-json';

/** Which `folders` entry each kind of file is written to. */
const FOLDER_OF: Record<PruneKind, keyof FileFolders> = {
  'debug-trace': 'debugTrace',
  'partial-trace': 'partialTrace',
  'full-trace': 'fullTrace',
  jsonl: 'jsonl',
  'table-csv': 'tables',
  'table-json': 'tables',
};

/** A kind's folder under <logDir>/<date>/, as path parts: its `folders` entry, with {ext} filled in for tables. */
function folderParts(cfg: LogConfig, kind: PruneKind): string[] {
  const entry = FOLDER_OF[kind];
  const folder = cfg.folders?.[entry] ?? DEFAULT_FOLDERS[entry];
  const ext = kind === 'table-csv' ? 'csv' : 'json';
  return folder
    .split('{ext}')
    .join(ext)
    .split(/[\\/]+/)
    .filter((part) => part !== '' && part !== '.');
}

interface PruneSpec {
  /** Folder under <logDir>/<date>/: the kind's `folders` entry. */
  dir: string[];
  /** Names this logger wrote; nothing else is touched. */
  own: RegExp;
  /**
   * Captures the run id: from the file name, or with `perWorkerFolders` from the folder name. A name it does not
   * match counts as its own run.
   */
  run: RegExp;
  /** Files sit one level down, in a `<runId>-<worker>` folder per parent log (table attachments). */
  perWorkerFolders: boolean;
  /** maxLogFiles applies (trace files). Attachments are pruned by run only: a table count says nothing about runs. */
  byFileCount: boolean;
}

function pruneSpec(cfg: LogConfig, kind: PruneKind): PruneSpec {
  if (kind === 'table-csv' || kind === 'table-json') {
    const ext = kind === 'table-csv' ? 'csv' : 'json';
    return {
      dir: folderParts(cfg, kind),
      // <runId>-<worker>/<NNN>-<heading>.<ext>
      own: new RegExp(`^\\d{3,}-.+\\.${ext}$`),
      run: /^(.+)-(?:main|w\d+)$/,
      perWorkerFolders: true,
      byFileCount: false,
    };
  }
  // <prefix>-<runId>-<worker>.<ext>; names before 0.5.0 used the whole kind (`full-trace-...`) and are still pruned.
  const prefix = `(?:${FILE_PREFIX[kind]}|${kind})`;
  return {
    dir: folderParts(cfg, kind),
    own: new RegExp(`^${prefix}-.+\\.(log|jsonl)$`),
    run: new RegExp(`^${prefix}-(.+)-(?:main|w\\d+)\\.(?:log|jsonl)$`),
    perWorkerFolders: false,
    byFileCount: true,
  };
}

/** The files of one kind in one date folder, with the name the run id is read from (file, or its worker folder). */
function listKind(dir: string, spec: PruneSpec): Array<{ file: string; runName: string }> {
  const read = (d: string): string[] => {
    try {
      return fs.readdirSync(d);
    } catch {
      return [];
    }
  };
  const out: Array<{ file: string; runName: string }> = [];
  if (!spec.perWorkerFolders) {
    for (const name of read(dir)) if (spec.own.test(name)) out.push({ file: path.join(dir, name), runName: name });
    return out;
  }
  for (const folder of read(dir)) {
    if (!spec.run.test(folder)) continue;
    for (const name of read(path.join(dir, folder))) {
      if (spec.own.test(name)) out.push({ file: path.join(dir, folder, name), runName: folder });
    }
  }
  return out;
}

function pruneOnce(cfg: LogConfig, kind: PruneKind): void {
  const spec = pruneSpec(cfg, kind);
  const maxFiles = spec.byFileCount && cfg.maxLogFiles != null && cfg.maxLogFiles > 0 ? cfg.maxLogFiles : null;
  const maxRuns = cfg.maxRuns != null && cfg.maxRuns > 0 ? cfg.maxRuns : null;
  if (maxFiles == null && maxRuns == null) return;
  if (runIdMissing()) return;
  // Per folder too: a process that changes `folders` prunes the new folder on its next write.
  const key = `${path.resolve(cfg.logDir)}|${kind}|${spec.dir.join('/')}`;
  if (PRUNED.has(key)) return;
  PRUNED.add(key);
  try {
    const { runId } = getRun();
    const runOf = (name: string): string => spec.run.exec(name)?.[1] ?? name;
    const files: Array<{ file: string; mtime: number; run: string; current: boolean }> = [];
    for (const day of fs.readdirSync(cfg.logDir, { withFileTypes: true })) {
      if (!day.isDirectory()) continue;
      for (const { file, runName } of listKind(path.join(cfg.logDir, day.name, ...spec.dir), spec)) {
        try {
          files.push({ file, mtime: fs.statSync(file).mtimeMs, run: runOf(runName), current: runName.includes(runId) });
        } catch {
          /* removed by another worker */
        }
      }
    }

    const newest = new Map<string, number>();
    for (const f of files) newest.set(f.run, Math.max(newest.get(f.run) ?? 0, f.mtime));
    const now = Date.now();
    const recentMs = cfg.recentRunMinutes * 60_000;
    const others = files.filter((f) => !f.current);
    const doomed = new Set<(typeof files)[number]>();

    if (maxFiles != null) {
      const keep = Math.max(0, maxFiles - (files.length - others.length));
      for (const f of [...others].sort((a, b) => b.mtime - a.mtime).slice(keep)) doomed.add(f);
    }
    if (maxRuns != null) {
      const otherRuns = [...new Set(others.map((f) => f.run))].sort((a, b) => newest.get(b)! - newest.get(a)!);
      const keep = Math.max(0, maxRuns - (others.length < files.length ? 1 : 0));
      const old = new Set(otherRuns.slice(keep));
      for (const f of others) if (old.has(f.run)) doomed.add(f);
    }

    for (const f of doomed) {
      if (now - newest.get(f.run)! < recentMs) continue;
      try {
        fs.rmSync(f.file, { force: true });
        // Remove folders this left empty (kind, attachments, date), never logDir itself.
        const root = path.resolve(cfg.logDir);
        for (let dir = path.dirname(path.resolve(f.file)); dir !== root && dir.startsWith(root); dir = path.dirname(dir)) {
          if (fs.readdirSync(dir).length > 0) break;
          fs.rmdirSync(dir);
        }
      } catch {
        /* in use, or already gone */
      }
    }
  } catch {
    /* retention must never break logging */
  }
}

export function closeAllFiles(): void {
  PRUNED.clear();
  NOTICED.clear();
  RUN_ID_WARNED = false;
  for (const fd of FD_CACHE.values()) {
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed */
    }
  }
  FD_CACHE.clear();
}

export function traceFilePath(cfg: LogConfig, kind: FileKind | 'jsonl', ext = 'log'): string {
  warnIfRunIdMissing();
  const { runId, runDate } = getRun();
  const w = workerLabel();
  return path.join(cfg.logDir, runDate, ...folderParts(cfg, kind), `${FILE_PREFIX[kind]}-${runId}-${w}.${ext}`);
}

// -- Table attachments (CSV + JSON, files.tables) -----------------------------

/** Per-process table counter. Never reset (not even by closeAllFiles), so a name is never reused and overwritten. */
let TABLE_SEQ = 0;

/** A heading as a file-name part: lowercase letters and digits (any script) joined by '-', at most 40 chars. */
export function headingSlug(heading: string): string {
  const slug = heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+/, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug || 'table';
}

/**
 * The next table's attachment name, `<runId>-<worker>/<NNN>-<heading>`, or undefined when files.tables is off.
 * The folder `<runId>-<worker>` is the part every trace file of this worker shares (`<PT|DT|FT>-<runId>-<worker>.log`),
 * so each parent log has its own folder. NNN counts tables in this process; a number whose file already exists
 * (another process with the same run id and worker label) is skipped rather than overwritten.
 */
export function nextTableFile(cfg: LogConfig, heading: string): string | undefined {
  if (!cfg.files.tables) return undefined;
  warnIfRunIdMissing();
  const folder = `${getRun().runId}-${workerLabel()}`;
  const slug = headingSlug(heading);
  let name: string;
  do {
    TABLE_SEQ += 1;
    name = `${folder}/${String(TABLE_SEQ).padStart(3, '0')}-${slug}`;
  } while (fs.existsSync(tableFilePath(cfg, 'csv', name)) || fs.existsSync(tableFilePath(cfg, 'json', name)));
  return name;
}

/** A table attachment's path under the date folder, with forward slashes: what the TABLE FILES line shows. */
export function tableFileLink(cfg: LogConfig, ext: 'csv' | 'json', file: string): string {
  return [...folderParts(cfg, ext === 'csv' ? 'table-csv' : 'table-json'), file].join('/') + `.${ext}`;
}

/** <logDir>/<runDate>/<folders.tables, default attachments/<csv|json>>/<runId>-<worker>/<NNN>-<heading>.<csv|json> */
export function tableFilePath(cfg: LogConfig, ext: 'csv' | 'json', file: string): string {
  const folder = folderParts(cfg, ext === 'csv' ? 'table-csv' : 'table-json');
  return path.join(cfg.logDir, getRun().runDate, ...folder, ...file.split('/')) + `.${ext}`;
}

/** JSON.stringify replacer for values JSON drops or garbles: Map, Set, bigint, Error. */
function jsonSafe(_key: string, v: unknown): unknown {
  if (v instanceof Map) return Object.fromEntries([...v.entries()].map(([k, x]) => [String(k), x]));
  if (v instanceof Set) return [...v];
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Error) return v.stack ?? v.message;
  return v;
}

/** redactText for attachment cells: mask each string value (never the serialized text, which would break JSON). */
function maskStrings(v: unknown, keys: readonly string[]): unknown {
  if (typeof v === 'string') return maskText(v, keys);
  if (Array.isArray(v)) return v.map((x) => maskStrings(x, keys));
  if (v instanceof Map) return new Map([...v.entries()].map(([k, x]) => [k, maskStrings(x, keys)]));
  if (v instanceof Set) return new Set([...v].map((x) => maskStrings(x, keys)));
  const proto = v !== null && typeof v === 'object' ? Object.getPrototypeOf(v) : undefined;
  if (proto === Object.prototype || proto === null) {
    return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, maskStrings(x, keys)]));
  }
  return v;
}

/** One CSV field (RFC 4180). A text cell that a spreadsheet would run as a formula gets a leading apostrophe. */
function csvField(v: unknown): string {
  let s: string;
  if (v == null) s = '';
  else if (typeof v === 'string') s = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  else if (typeof v === 'object') s = JSON.stringify(v, jsonSafe) ?? String(v);
  else s = String(v);
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** UTF-8 BOM (so Excel reads non-ASCII correctly), header row, then one row per table row; CRLF line ends. */
export function tableToCsv(t: Pick<TableData, 'headers' | 'rows'>): string {
  const lines = [t.headers.map(csvField).join(',')];
  for (const row of t.rows) lines.push(t.headers.map((h) => csvField(row[h])).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

/** The JSON attachment: where the table came from, then its rows. */
export function tableToJson(ev: Pick<LogEvent, 'time' | 'level' | 'worker' | 'test'>, t: TableData): string {
  const doc = {
    title: t.title,
    time: ev.time.toISOString(),
    level: ev.level,
    worker: ev.worker,
    runId: getRun().runId,
    test: ev.test,
    meta: t.meta,
    columns: t.headers,
    rows: t.rows,
  };
  if (doc.meta === undefined) return JSON.stringify(doc, jsonSafe, 2) + '\n';
  try {
    return JSON.stringify(doc, jsonSafe, 2) + '\n';
  } catch (e) {
    // A meta that cannot be serialized (a cycle, a toJSON that throws) must not cost the rows their JSON file.
    warnOnce(`[advanced-logger] a table's meta could not be written to its JSON file (${(e as Error)?.message ?? e}); the file has the rows without it.`);
    return JSON.stringify({ ...doc, meta: undefined }, jsonSafe, 2) + '\n';
  }
}

/** Writes each table's CSV and JSON attachment. All levels, like debug-trace; non-table events are ignored. */
export const tableFilesSink: Sink = {
  accepts: (_level, cfg) => cfg.files.tables,
  write(ev, cfg) {
    const t = ev.table;
    if (!t?.file) return;
    const masked: TableData = cfg.redactText
      ? {
          ...t,
          title: t.title === undefined ? undefined : maskText(t.title, cfg.redactKeys),
          rows: t.rows.map((r) => maskStrings(r, cfg.redactKeys) as Record<string, unknown>),
          meta: t.meta === undefined ? undefined : (maskStrings(t.meta, cfg.redactKeys) as Record<string, unknown>),
        }
      : t;
    // One text at a time: the CSV is written before the JSON is built, so a JSON problem never costs the CSV.
    for (const ext of ['csv', 'json'] as const) {
      const text = ext === 'csv' ? tableToCsv(masked) : tableToJson(ev, masked);
      const file = tableFilePath(cfg, ext, t.file);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    pruneOnce(cfg, 'table-csv');
    pruneOnce(cfg, 'table-json');
  },
};

function fileSink(kind: FileKind, enabled: (cfg: LogConfig) => boolean, rootOnly: boolean, render: (ev: LogEvent, cfg: LogConfig) => string[]): Sink {
  return {
    accepts: (level, cfg) => enabled(cfg) && (!rootOnly || levelEnabled(cfg.level, level)),
    write(ev, cfg) {
      const lines = render(ev, cfg);
      if (lines.length === 0) return;
      const prefix = `${ev.worker} │ `;
      appendSync(traceFilePath(cfg, kind), lines.map((l) => `${prefix}${stripAnsi(l)}`).join('\n') + '\n');
      pruneOnce(cfg, kind);
    },
  };
}

/** `<file>|<limit>` pairs whose one-time truncation notice is written. Reset by closeAllFiles(). */
const NOTICED = new Set<string>();

/** The truncation notice as a WARN line, the first time this file sees a cut at this limit; otherwise nothing. */
function truncationNotice(ev: LogEvent, cfg: LogConfig, kind: FileKind): string[] {
  const t = ev.truncation!;
  const key = `${traceFilePath(cfg, kind)}|${t.limit}`;
  if (NOTICED.has(key)) return [];
  NOTICED.add(key);
  return splitLines(t.notice!).map((l) => body({ ...ev, label: 'WARN' }, cfg, l));
}

export const partialTraceSink = fileSink('partial-trace', (c) => c.files.partialTrace, true, (ev, cfg) => {
  if (ev.truncation?.part === 'warn') return [];
  const lines = splitLines(ev.message).map((l) => body(ev, cfg, l));
  return ev.truncation?.part === 'cut' ? [...truncationNotice(ev, cfg, 'partial-trace'), ...lines] : lines;
});

export const debugTraceSink = fileSink('debug-trace', (c) => c.files.debugTrace, false, (ev, cfg) => {
  const part = ev.truncation?.part;
  if (part === 'warn' || part === 'copy') return [];
  const lines = splitLines(part === 'cut' ? ev.truncation!.full! : ev.message).map((l, i) => {
    const b = body(ev, cfg, l);
    return i === 0 && ev.caller ? b + cfg.segmentDivider + ev.caller : b;
  });
  return part === 'cut' ? [...truncationNotice(ev, cfg, 'debug-trace'), ...lines] : lines;
});

export const fullTraceSink = fileSink('full-trace', (c) => c.files.fullTrace, false, (ev, cfg) =>
  splitLines(ev.message).map((l) => {
    const b = body(ev, cfg, l);
    return ev.chain ? b + cfg.segmentDivider + '[CHAIN] ' + ev.chain : b;
  }),
);

// -- Structured JSONL (opt-in) ----------------------------------------------

export const jsonlSink: Sink = {
  accepts: (_level, cfg) => cfg.files.jsonl,
  write(ev, cfg) {
    const rec = {
      time: ev.time.toISOString(),
      level: ev.level,
      intent: ev.intent,
      label: ev.label,
      message: stripAnsi(ev.message),
      caller: ev.caller || undefined,
      chain: ev.chain || undefined,
      worker: ev.worker,
      test: ev.test,
      visible: levelEnabled(cfg.level, ev.level),
    };
    appendSync(traceFilePath(cfg, 'jsonl', 'jsonl'), JSON.stringify(rec) + '\n');
    pruneOnce(cfg, 'jsonl');
  },
};

// -- In-memory capture (used by the Playwright fixture) ----------------------

export interface Capture {
  /** Plain-text lines as they would appear in partial-trace. */
  text(): string;
  stop(): string;
}

const CAPTURES = new Set<string[]>();

export const captureSink: Sink = {
  accepts: (level, cfg) => CAPTURES.size > 0 && levelEnabled(cfg.level, level),
  write(ev, cfg) {
    const lines = splitLines(ev.message).map((l) => stripAnsi(body(ev, cfg, l)));
    for (const buf of CAPTURES) buf.push(...lines);
  },
};

export function captureLogs(): Capture {
  const buf: string[] = [];
  CAPTURES.add(buf);
  return {
    text: () => buf.join('\n'),
    stop: () => {
      CAPTURES.delete(buf);
      return buf.join('\n');
    },
  };
}

// -- Registry ----------------------------------------------------------------

const CUSTOM = new Set<Sink>();
export const addSink = (s: Sink): void => void CUSTOM.add(s);
export const removeSink = (s: Sink): void => void CUSTOM.delete(s);

export function activeSinks(): Sink[] {
  return [consoleSink, partialTraceSink, debugTraceSink, fullTraceSink, jsonlSink, tableFilesSink, captureSink, ...CUSTOM];
}

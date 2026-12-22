import { BOLD, RESET } from './ansi';
import { config, truncateCell, warnOnce } from './config';
import { dispatch, themed } from './core';
import * as fs from 'node:fs';
import { type TableData, type TableFiles, nextTableFile, tableFileLink, tableFilePath } from './sinks';
import { type LevelName, type LogAction, LogIntent, TABLE_COLUMNS_FG, TABLE_TITLE_FG } from './theme';

export type Fields = Map<string, unknown> | Record<string, unknown>;
export type Row = Fields;

// -- helpers -----------------------------------------------------------------

/** Ordered key/value builder. Throws on an odd number of arguments. */
export function fields(...pairs: unknown[]): Map<string, unknown> {
  if (pairs.length % 2 !== 0) throw new TypeError('fields() requires an even number of key/value arguments');
  const map = new Map<string, unknown>();
  for (let i = 0; i < pairs.length; i += 2) map.set(String(pairs[i]), pairs[i + 1]);
  return map;
}

/**
 * Like fields(), but a logging call must never throw back into the caller: a dangling
 * trailing key (odd pair count) is kept under a sentinel key instead of raising.
 */
function safeFields(...pairs: unknown[]): Map<string, unknown> {
  if (pairs.length % 2 === 0) return fields(...pairs);
  const map = fields(...pairs.slice(0, -1));
  map.set('(unpaired)', pairs[pairs.length - 1]);
  return map;
}

const isMap = (v: unknown): v is Map<unknown, unknown> => v instanceof Map;

function isRecord(v: unknown): v is Record<string, unknown> {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    !(v instanceof Date) &&
    !(v instanceof Error) &&
    !(v instanceof Map) &&
    Object.prototype.toString.call(v) === '[object Object]'
  );
}

const isFields = (v: unknown): v is Fields => isMap(v) || isRecord(v);

function entriesOf(f: Fields): Array<[string, unknown]> {
  return isMap(f) ? [...f.entries()].map(([k, v]) => [String(k), v]) : Object.entries(f);
}

const str = (m: unknown): string => (m == null ? 'null' : typeof m === 'string' ? m : String(m));

/** A blank entry in redactKeys is ignored: every key contains '', so it would mask everything. */
function sensitive(key: string): boolean {
  const k = key.toLowerCase();
  return config().redactKeys.some((r) => r.trim() !== '' && k.includes(r.toLowerCase()));
}

/** Java Arrays.deepToString-style rendering for arrays; JSON for plain objects. */
export function formatValue(v: unknown): string {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (Array.isArray(v)) return `[${v.map(formatValue).join(', ')}]`;
  if (v instanceof Error) return v.stack ?? v.message;
  if (isMap(v)) return `{${[...v.entries()].map(([k, x]) => `${String(k)}=${formatValue(x)}`).join(', ')}}`;
  if (isRecord(v)) {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

/**
 * '***' when the key is sensitive; otherwise the value, with sensitive keys masked at any depth inside objects, Maps
 * and arrays. Returns a copy, never touching the caller's object; a cycle prints as '[Circular]'.
 */
const redacted = (key: string, v: unknown): unknown => (sensitive(key) ? '***' : redactDeep(v, new WeakSet()));

/** What table() accepts after the title. */
export interface TableOptions {
  /** The caller's own facts about the table, written to its JSON file as `meta`. A plain object; redacted like the rows. */
  meta?: Record<string, unknown>;
  /** Called with the absolute paths of the CSV and JSON files, once both are written; not called otherwise. */
  onFiles?: (files: TableFiles) => void;
}

/**
 * table()'s options, each read once. Options that cannot be read (a Proxy or getter that throws) are skipped with a
 * one-time warning; table() never throws for them.
 */
function tableOptions(options: TableOptions | undefined): { meta?: Record<string, unknown>; onFiles?: (files: TableFiles) => void } {
  let meta: unknown;
  let onFiles: unknown;
  try {
    meta = options?.meta;
    onFiles = options?.onFiles;
  } catch (e) {
    warnOnce(`[advanced-logger] table() options could not be read (${(e as Error)?.message ?? e}); they were skipped.`);
    return {};
  }
  return { meta: tableMeta(meta), onFiles: typeof onFiles === 'function' ? (onFiles as (files: TableFiles) => void) : undefined };
}

/**
 * options.meta as the JSON file will hold it: an object's own entries, redacted by key like the rows, a toJSON method
 * left out (it would otherwise write unredacted data). Anything that is not an object the rows would take, or that
 * cannot be read (a getter that throws), is skipped with a one-time warning; table() never throws for it.
 */
function tableMeta(meta: unknown): Record<string, unknown> | undefined {
  try {
    if (meta === undefined) return undefined;
    if (!isRecord(meta)) {
      warnOnce("[advanced-logger] table() options.meta must be a plain object, as in { meta: { source: 'orders' } }; it was skipped.");
      return undefined;
    }
    return Object.fromEntries(ownData(meta as Fields).map(([k, v]) => [k, redacted(k, v)]));
  } catch (e) {
    warnOnce(`[advanced-logger] table() options.meta could not be read (${(e as Error)?.message ?? e}); it was skipped.`);
    return undefined;
  }
}

/** A row's or meta's entries without a toJSON method, which would bypass redaction. Other functions stay, as before. */
const ownData = (f: Fields): Array<[string, unknown]> => entriesOf(f).filter(([k, v]) => !(k === 'toJSON' && typeof v === 'function'));

function redactDeep(v: unknown, seen: WeakSet<object>): unknown {
  if (v === null || typeof v !== 'object' || v instanceof Error || v instanceof Date) return v;
  if (seen.has(v)) return '[Circular]';
  // Redact what JSON.stringify would print, so a toJSON() result is checked too.
  const json = (v as { toJSON?: unknown }).toJSON;
  if (typeof json === 'function') {
    let j: unknown;
    try {
      j = json.call(v);
    } catch {
      return v; // formatValue falls back to String(v) when serializing throws
    }
    if (j !== v) return redactDeep(j, seen);
  }
  seen.add(v);
  try {
    if (Array.isArray(v)) return v.map((x) => redactDeep(x, seen));
    if (isMap(v)) return new Map([...v.entries()].map(([k, x]) => [k, sensitive(String(k)) ? '***' : redactDeep(x, seen)]));
    // A Set's items are written to the JSON attachment as an array, so they are redacted like one.
    if (v instanceof Set) return new Set([...v].map((x) => redactDeep(x, seen)));
    if (isRecord(v)) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = sensitive(k) ? '***' : redactDeep(x, seen);
      return out;
    }
    return v;
  } finally {
    seen.delete(v);
  }
}

const mask = (text: string | null | undefined): string => (text == null ? '***' : '*'.repeat(text.length));

function center(s: string, width: number): string {
  const plain = s.replace(/\u001b\[[;\d]*m/g, '');
  const len = plain.length;
  if (len >= width) return s.slice(0, width);
  const left = Math.floor((width - len) / 2);
  return ' '.repeat(left) + s + ' '.repeat(width - len - left);
}

// -- LogActions --------------------------------------------------------------

/**
 * One instance per level (debug/info/warn/error). Every action method has its own foreground (ACTION_FG, in its
 * intent's hue family) on the theme background; plain log lines use the level's foreground.
 */
export class LogActions {
  constructor(readonly level: LevelName) {}

  // -- INTERACTION
  click(m: unknown, ...more: unknown[]): void { this.act(LogIntent.INTERACTION, 'CLICK [>]', 'click', m, more); }
  checkbox(m: unknown, ...more: unknown[]): void { this.act(LogIntent.INTERACTION, 'CHECKBOX [x]', 'checkbox', m, more); }
  text(m: unknown, ...more: unknown[]): void { this.act(LogIntent.INTERACTION, 'TEXT [T]', 'text', m, more); }
  input(m: unknown, ...more: unknown[]): void { this.act(LogIntent.INTERACTION, 'INPUT [>>]', 'input', m, more); }
  dropdown(m: unknown, ...more: unknown[]): void { this.act(LogIntent.INTERACTION, 'DROPDOWN [v]', 'dropdown', m, more); }
  toggle(m: unknown, ...more: unknown[]): void { this.act(LogIntent.INTERACTION, 'TOGGLE [o]', 'toggle', m, more); }
  upload(m: unknown, ...more: unknown[]): void { this.act(LogIntent.INTERACTION, 'UPLOAD [^]', 'upload', m, more); }
  hover(m: unknown, ...more: unknown[]): void { this.act(LogIntent.INTERACTION, 'HOVER [*]', 'hover', m, more); }
  clear(m: unknown, ...more: unknown[]): void { this.act(LogIntent.INTERACTION, 'CLEAR [-]', 'clear', m, more); }
  key(m: unknown, ...more: unknown[]): void { this.act(LogIntent.INTERACTION, 'KEY [#]', 'key', m, more); }
  /** Logs the password masked, never the value. */
  password(text: string | null | undefined, label?: string): void {
    this.msg(LogIntent.INTERACTION, 'PASSWORD [**]', label === undefined ? mask(text) : `${mask(text)} | ${label}`, 'password');
  }

  // -- NAVIGATION
  navigate(m: unknown, ...more: unknown[]): void { this.act(LogIntent.NAVIGATION, 'NAVIGATE [=>]', 'navigate', m, more); }
  tab(m: unknown, ...more: unknown[]): void { this.act(LogIntent.NAVIGATION, 'TAB [->]', 'tab', m, more); }
  frame(m: unknown, ...more: unknown[]): void { this.act(LogIntent.NAVIGATION, 'FRAME [{}]', 'frame', m, more); }
  breadcrumb(m: unknown, ...more: unknown[]): void { this.act(LogIntent.NAVIGATION, 'BREADCRUMB [/]', 'breadcrumb', m, more); }

  // -- OBSERVE
  wait(m: unknown, ...more: unknown[]): void { this.act(LogIntent.OBSERVE, 'WAIT [~]', 'wait', m, more); }
  search(m: unknown, ...more: unknown[]): void { this.act(LogIntent.OBSERVE, 'SEARCHED [*]', 'search', m, more); }
  result(m: unknown, ...more: unknown[]): void { this.act(LogIntent.OBSERVE, 'RESULT [:]', 'result', m, more); }

  // -- VERIFY
  verifying(m: unknown, ...more: unknown[]): void { this.act(LogIntent.VERIFY, 'VERIFY [?]', 'verifying', m, more); }

  // -- SUCCESS
  success(m: unknown, ...more: unknown[]): void { this.act(LogIntent.SUCCESS, 'SUCCESS [+]', 'success', m, more); }
  complete(m: unknown, ...more: unknown[]): void { this.act(LogIntent.SUCCESS, 'COMPLETE [+]', 'complete', m, more); }

  // -- ALERT
  error(m: unknown, ...more: unknown[]): void { this.act(LogIntent.ALERT, 'ERROR [x]', 'error', m, more); }
  failed(m: unknown, ...more: unknown[]): void { this.act(LogIntent.ALERT, 'FAILED [x]', 'failed', m, more); }
  timeout(m: unknown, ...more: unknown[]): void { this.act(LogIntent.ALERT, 'TIMEOUT [!!]', 'timeout', m, more); }
  validation(m: unknown, ...more: unknown[]): void { this.act(LogIntent.ALERT, 'VALIDATION [?!]', 'validation', m, more); }
  fallback(m: unknown, ...more: unknown[]): void { this.act(LogIntent.ALERT, 'FALLBACK [<-]', 'fallback', m, more); }
  skip(m: unknown, ...more: unknown[]): void { this.act(LogIntent.ALERT, 'SKIP [>>]', 'skip', m, more); }

  // -- DATA
  grid(m: unknown, ...more: unknown[]): void { this.act(LogIntent.DATA, 'GRID [#]', 'grid', m, more); }

  /**
   * `table("text")` logs a TABLE line. `table(row | rows, title)` renders an ASCII table under that title, and (with
   * files.tables) writes its CSV and JSON files named `<NNN>-<title>`. The title is required; called without one
   * (plain JS, older code), the table still renders, without a title row, and its files are named `untitled`, with
   * a one-time warning.
   * `options.meta`: the caller's own facts about the table (where the rows came from, say), written to the JSON file as
   * `meta` and redacted like the rows; the console and the traces do not show it. `options.onFiles` is called with
   * the absolute paths of the CSV and JSON files once both are written (not when files.tables is off, there are no
   * rows, or a write failed).
   */
  table(data: string): void;
  table(data: Row | Row[] | null | undefined, title: string, options?: TableOptions): void;
  table(data: unknown, title?: string, options?: TableOptions): void {
    if (typeof data === 'string') return this.msg(LogIntent.DATA, 'TABLE [=]', data, 'table');
    const titled = typeof title === 'string' && title.trim() !== '';
    if (!titled) {
      warnOnce(
        "[advanced-logger] table() was called without a title. Pass one, as in info.table(rows, 'Users'): it is " +
          "shown above the table and names the table's CSV and JSON files. Untitled tables' files are named 'untitled'.",
      );
    }
    const { meta, onFiles } = tableOptions(options);
    const files = this.tableInternal(data, titled ? title : undefined, titled ? title! : 'untitled', meta);
    if (files !== undefined && onFiles !== undefined) onFiles(files);
  }

  /** `title` is the console title row (none when undefined); `heading` names the CSV/JSON files. */
  private tableInternal(data: unknown, title: string | undefined, heading: string, meta?: Record<string, unknown>): TableFiles | undefined {
    if (data == null || (Array.isArray(data) && data.length === 0) || (isFields(data) && ownData(data).length === 0)) {
      this.msg(LogIntent.DATA, 'TABLE', Array.isArray(data) || data == null ? 'No rows to display.' : 'No data to display.', 'table');
      return undefined;
    }
    return this.renderTable(Array.isArray(data) ? (data as Row[]) : [data as Row], title, heading, meta);
  }

  /** Aligned `key : value` lines. */
  row(data: Row | null | undefined): void {
    if (data == null || entriesOf(data).length === 0) return this.msg(LogIntent.DATA, 'ROW', '(empty)', 'row');
    const entries = entriesOf(data);
    const w = Math.max(...entries.map(([k]) => k.length));
    for (const [k, v] of entries) {
      this.msg(LogIntent.DATA, 'ROW', `${k.padEnd(w)} : ${truncateCell(redacted(k, v))}`, 'row');
    }
  }

  // -- tree / resolved

  tree(heading: string, fieldsOrFirst?: Fields | unknown, ...rest: unknown[]): void {
    this.treeInternal(heading, this.toFields(fieldsOrFirst, rest), LogIntent.BASE, 'LOG');
  }

  /** `resolved("msg")`, or a heading plus fields or rows, like every action. */
  resolved(heading: string, ...more: unknown[]): void { this.act(LogIntent.SUCCESS, 'RESOLVED [ok]', 'resolved', heading, more); }

  // -- log overloads -----------------------------------------------------------

  /**
   * log("message")             -> level-labelled line
   * log(obj | array | map)     -> table / indexed list
   * log("heading", {k: v})     -> key/value tree
   * log("heading", "k", v, ..) -> key/value tree from pairs
   * log("heading", array|value)-> "heading: value" (arrays render as an indexed list)
   */
  log(message: string): void;
  log(obj: unknown): void;
  log(heading: string, fields: Fields): void;
  log(heading: string, ...pairsOrValue: unknown[]): void;
  log(...args: unknown[]): void {
    const label = this.level;
    if (args.length === 0) return this.msg(LogIntent.BASE, label, '');
    if (args.length === 1) {
      const [a] = args;
      if (typeof a === 'string') return this.msg(LogIntent.BASE, label, a);
      return this.logObject(a);
    }
    const heading = str(args[0]);
    const second = args[1];
    if (args.length === 2) {
      if (isFields(second)) return this.treeInternal(heading, second, LogIntent.BASE, label);
      return this.logHeadingValue(heading, second);
    }
    this.treeInternal(heading, safeFields(...args.slice(1)), LogIntent.BASE, label);
  }

  // -- internals ---------------------------------------------------------------

  /**
   * Every action's shape: `act(m)` is one line. `act(heading, rows[])` is the heading line, then a table of the rows,
   * its files named after the heading. `act(heading, fields | ...pairs)` is the heading and a key/value tree. Every
   * line but the table's carries the action's label and color.
   */
  private act(intent: LogIntent, label: string, action: LogAction, m: unknown, more: unknown[]): void {
    const [first, ...rest] = more;
    if (rest.length === 0 && Array.isArray(first) && first.every(isFields)) {
      this.msg(intent, label, m, action);
      this.tableInternal(first, undefined, str(m));
      return;
    }
    const f = this.toFields(first, rest);
    if (f === undefined) return this.msg(intent, label, m, action);
    this.treeInternal(str(m), f, intent, label, action);
  }

  private toFields(first: unknown, rest: unknown[]): Fields | undefined {
    if (first === undefined && rest.length === 0) return undefined;
    if (rest.length === 0 && isFields(first)) return first;
    return safeFields(first, ...rest);
  }

  private logObject(obj: unknown): void {
    if (obj == null) return this.msg(LogIntent.BASE, 'LOG', 'null');
    // log(object) has no title to show; its table files are named 'log'.
    if (isMap(obj) || isRecord(obj)) {
      this.tableInternal(obj, undefined, 'log');
      return;
    }
    if (Array.isArray(obj)) return this.logList(obj);
    if (obj instanceof Error) return this.msg(LogIntent.BASE, 'LOG', obj.stack ?? obj.message);
    this.msg(LogIntent.BASE, 'LOG', String(obj));
  }

  private logHeadingValue(heading: string, v: unknown): void {
    if (v == null) return this.msg(LogIntent.BASE, 'LOG', `${heading}: null`);
    if (Array.isArray(v)) {
      this.msg(LogIntent.BASE, 'LOG', `${heading}:`);
      return this.logList(v);
    }
    this.msg(LogIntent.BASE, 'LOG', `${heading}: ${formatValue(v)}`);
  }

  private logList(list: unknown[]): void {
    if (list.length === 0) return this.msg(LogIntent.BASE, 'LOG', '(empty list)');
    list.forEach((item, i) => {
      const prefix = `  [${i}] `;
      if (isFields(item)) {
        this.msg(LogIntent.BASE, 'LOG', prefix);
        this.tableInternal(item, undefined, `list item ${i}`);
      } else {
        this.msg(LogIntent.BASE, 'LOG', prefix + formatValue(item));
      }
    });
  }

  private renderTable(rows: Row[], title: string | undefined, heading: string, meta?: Record<string, unknown>): TableFiles | undefined {
    const normalized = rows.map((r) => ownData(r).map(([k, v]) => [k, redacted(k, v)] as [string, unknown]));
    const widths = new Map<string, number>();
    for (const row of normalized) {
      for (const [col, raw] of row) {
        const val = truncateCell(raw);
        widths.set(col, Math.max(widths.get(col) ?? col.length, col.length, val.length));
      }
    }
    const headers = [...widths.keys()];
    // themed() is '' when ansi is off or both fg and bg are off; the table's own bold/reset follow it.
    const color = themed(this.level, LogIntent.DATA, 'table');
    const styled = color !== '';
    const rst = styled ? RESET : '';
    const w = (h: string): number => widths.get(h)!;
    if (title) {
      // Widen the last column so a title longer than the table fits instead of being cut.
      const inner = headers.reduce((n, h) => n + w(h) + 3, -1);
      const need = title.length + 2;
      if (inner < need) widths.set(headers.at(-1)!, w(headers.at(-1)!) + need - inner);
    }

    const hBorder = '+' + headers.map((h) => '-'.repeat(w(h) + 2)).join('+') + '+';
    const headerRow = '|' + headers.map((h) => ' ' + truncateCell(h).padEnd(w(h)) + ' ').join('|') + '|';

    // The title row and the column-name row each have their own shade, both darker than the table body (bold, like
    // the rest). They are foregrounds, so they follow fg; after each, the table's own style is restored (background
    // included).
    const headerStyled = styled && config().fg;
    const shade = (fg: string, line: string): string => (headerStyled ? fg + BOLD + line + color : line);

    const out: string[] = [hBorder];
    if (title) {
      out.push(shade(TABLE_TITLE_FG, '|' + center(` ${title} `, headerRow.length - 2) + '|'));
      out.push(hBorder);
    }
    out.push(shade(TABLE_COLUMNS_FG, headerRow), hBorder);
    for (const row of normalized) {
      const byKey = new Map(row);
      out.push('|' + headers.map((h) => ' ' + truncateCell(byKey.get(h) ?? '').padEnd(w(h)) + ' ').join('|') + '|');
    }
    out.push(hBorder);

    const cfg = config();
    const file = nextTableFile(cfg, heading);
    const table: TableData = { title, headers, rows: normalized.map((r) => Object.fromEntries(r)), file, meta };
    dispatch(this.level, null, color, 'TABLE', '\n' + out.join('\n') + rst, table);
    if (file === undefined) return undefined;
    // Links the table in the traces to its files. DEBUG, so the console shows it only at level debug.
    const where = `${tableFileLink(cfg, 'csv', file)} | ${tableFileLink(cfg, 'json', file)}`;
    dispatch('DEBUG', LogIntent.DATA, themed('DEBUG', LogIntent.DATA, 'table'), 'TABLE FILES', where);
    // The sink reports a failed write on stderr and carries on, so only files that are there are returned.
    const written: TableFiles = { csv: tableFilePath(cfg, 'csv', file), json: tableFilePath(cfg, 'json', file) };
    return fs.existsSync(written.csv) && fs.existsSync(written.json) ? written : undefined;
  }

  private treeInternal(heading: string, f: Fields | undefined, intent: LogIntent, label: string, action?: LogAction): void {
    if (heading == null || f == null) return;
    this.msg(intent, label, heading, action);
    const entries = entriesOf(f);
    entries.forEach(([k, v], i) => {
      const prefix = i < entries.length - 1 ? '          ├─ ' : '          └─ ';
      this.msg(intent, label, `${prefix}${k.padEnd(12)}: ${formatValue(redacted(k, v))}`, action);
    });
  }

  /** `action` picks the line's own color within its intent family; without it the intent's color is used. */
  protected msg(intent: LogIntent, label: string, message: unknown, action?: LogAction): void {
    dispatch(this.level, intent, themed(this.level, intent, action), label, str(message));
  }
}

import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Config file backups for the CLI: `init` saves the file before changing it, `restore <n>` puts one back (saving
 * the current file first, so a restore can be undone too). The newest KEEP are kept, in BACKUP_DIR next to the
 * config, named `<yyyyMMdd-HHmmss-SSS>[-<k>]__<config file name>` so they sort by time and say what they restore.
 */
export const BACKUP_DIR = '.logger-config-backups';
export const KEEP = 5;

export interface Backup {
  /** 1 is the oldest, KEEP the newest. */
  n: number;
  file: string;
  /** The config file it restores (`logger.config.ts`). */
  target: string;
  time: Date;
}

const NAME = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})(?:-(\d+))?__(.+)$/;

const pad = (v: number, w = 2): string => String(v).padStart(w, '0');
const stampOf = (d: Date): string =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;

/** Oldest first, numbered from 1. Files in the folder that are not backups are ignored. */
export function listBackups(dir: string): Backup[] {
  const folder = path.join(dir, BACKUP_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(folder);
  } catch {
    return [];
  }
  return names
    .map((name) => ({ name, m: NAME.exec(name) }))
    .filter((x): x is { name: string; m: RegExpExecArray } => x.m !== null)
    .map(({ name, m }) => {
      const [y, mo, d, h, mi, s, ms] = m.slice(1, 8).map(Number) as [number, number, number, number, number, number, number];
      return { file: path.join(folder, name), target: m[9]!, time: new Date(y, mo - 1, d, h, mi, s, ms), seq: Number(m[8] ?? 0) };
    })
    .sort((a, b) => a.time.getTime() - b.time.getTime() || a.seq - b.seq)
    .map(({ seq: _seq, ...b }, i) => ({ ...b, n: i + 1 }));
}

/** Copies `configFile` into the backup folder, then drops the oldest beyond KEEP. Returns the backup's path. */
export function backupConfig(configFile: string): string {
  const dir = path.dirname(configFile);
  const folder = path.join(dir, BACKUP_DIR);
  fs.mkdirSync(folder, { recursive: true });
  // The folder ignores itself, so backups never end up in a commit and the user's .gitignore is not touched.
  const ignore = path.join(folder, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '# Created by advanced-logger: config file backups, not for commits.\n*\n');

  const stamp = stampOf(new Date());
  const base = path.basename(configFile);
  let file = path.join(folder, `${stamp}__${base}`);
  for (let k = 1; fs.existsSync(file); k++) file = path.join(folder, `${stamp}-${k}__${base}`);
  fs.copyFileSync(configFile, file);

  const all = listBackups(dir);
  for (const old of all.slice(0, Math.max(0, all.length - KEEP))) fs.rmSync(old.file, { force: true });
  return file;
}

export interface RestoreOutcome {
  ok: boolean;
  message: string;
}

/**
 * Puts backup `n` (as numbered by listBackups before this call) back in place. The current file is backed up first,
 * which may drop the oldest backup, so backup n is read before that.
 */
export function restoreConfig(dir: string, n: number): RestoreOutcome {
  const all = listBackups(dir);
  if (all.length === 0) return { ok: false, message: `No backups in ${path.join(dir, BACKUP_DIR)}. init makes one each time it changes the config file.` };
  const chosen = all.find((b) => b.n === n);
  if (!Number.isInteger(n) || !chosen) {
    return { ok: false, message: `There is no backup ${n}. Choose 1 (oldest) to ${all.length} (newest); run "backups" to see them.` };
  }
  const content = fs.readFileSync(chosen.file, 'utf8');
  const target = path.join(dir, chosen.target);
  const saved = fs.existsSync(target) ? backupConfig(target) : undefined;
  const stamped = target.endsWith('.json') ? content : withStamp(content, `restore of backup ${n}, saved ${describeTime(chosen.time)}`);
  fs.writeFileSync(target, stamped);
  return {
    ok: true,
    message:
      `Restored ${chosen.target} from backup ${n} (${describeTime(chosen.time)}).` +
      (saved ? ` The version it replaced is now the newest backup (${KEEP} are kept).` : ''),
  };
}

const STAMP = /^\/\/ Last modified by CLI: .*$/m;

/**
 * The text with its first line saying when the CLI last changed it and how (`by`: "init", "restore of backup 2, ..."),
 * replacing an earlier such line. Not for JSON, which has no comments. Edits made by hand do not update it, which
 * is why the line says "by CLI".
 */
export function withStamp(text: string, by: string, now = new Date()): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const line = `// Last modified by CLI: ${describeTime(now)} (${by})`;
  return STAMP.test(text) ? text.replace(STAMP, line) : line + eol + text;
}

export const describeTime = (d: Date): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/** The numbered list the `backups` command prints. */
export function formatBackups(dir: string): string {
  const all = listBackups(dir);
  if (all.length === 0) return `No backups in ${path.join(dir, BACKUP_DIR)}.`;
  return all
    .map((b) => `  ${b.n}  ${describeTime(b.time)}  ${b.target}${b.n === 1 ? '  (oldest)' : ''}${b.n === all.length && all.length > 1 ? '  (newest)' : ''}`)
    .join('\n');
}

#!/usr/bin/env node
import { KEEP, formatBackups, restoreConfig } from './configBackup';
import { init } from './init';

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const PKG = (require('../package.json') as { name: string }).name;

export const USAGE = `Usage: npx ${PKG} <command>

  init         Create logger.config.ts in the current folder: common options set to their
               defaults, advanced ones commented out. If a config file already exists, add
               only the options it does not mention yet, after backing it up.
  backups      List the config backups, 1 (oldest) to ${KEEP} (newest).
  restore <n>  Put backup n back. The current file is backed up first, so this can be undone.`;

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

/** Runs one CLI command in `dir`. Returns the exit code. */
export function run(args: string[], dir: string, io: Io): number {
  const [command, ...rest] = args;
  const done = (ok: boolean, message: string): number => {
    (ok ? io.out : io.err)(message + '\n');
    return ok ? 0 : 1;
  };

  if (command === 'init' && rest.length === 0) {
    const outcome = init(dir, PKG);
    const code = done(outcome.action !== 'refused', outcome.message);
    if (outcome.action === 'created') io.out('Next: call initRun() from your Playwright globalSetup, so all workers share one run id.\n');
    return code;
  }
  if (command === 'backups' && rest.length === 0) return done(true, formatBackups(dir));
  if (command === 'restore' && rest.length === 1 && /^\d+$/.test(rest[0]!)) {
    const r = restoreConfig(dir, Number(rest[0]));
    return done(r.ok, r.message);
  }
  const help = command === undefined || command === '--help' || command === '-h';
  return done(help, (help ? '' : `Unknown command: ${args.join(' ')}\n\n`) + USAGE);
}

if (require.main === module) {
  process.exitCode = run(process.argv.slice(2), process.cwd(), {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
  });
}

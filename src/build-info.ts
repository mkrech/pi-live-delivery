/**
 * Which state of the extension is loaded. pi loads extensions once at startup, so a running pi
 * keeps the old code after the files change; that is easy to miss, and two pi tabs with different
 * code (one with the run lock, one without) defeat the lock. The fingerprint is the newest mtime
 * of the files pi loads, so uncommitted edits count too.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BuildInfo {
  version: string;
  /** Short git commit of the extension folder, '' outside git. */
  commit: string;
  /** Uncommitted changes in src/, skills/ or package.json. */
  dirty: boolean;
  /** Newest mtime (ms) of the loaded files. */
  fingerprint: number;
}

/** Folder of the extension package (parent of src/). */
export const EXTENSION_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

const WATCHED = ['src', 'skills', 'package.json'];

function newestMtime(path: string): number {
  let st;
  try {
    st = statSync(path);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return st.mtimeMs;
  let max = 0;
  for (const name of readdirSync(path)) max = Math.max(max, newestMtime(join(path, name)));
  return max;
}

export function fingerprint(dir: string): number {
  return Math.max(0, ...WATCHED.map((p) => newestMtime(join(dir, p))));
}

function git(dir: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  } catch {
    return undefined;
  }
}

export function readBuildInfo(dir: string = EXTENSION_DIR): BuildInfo {
  let version = '?';
  try {
    version = String(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version ?? '?');
  } catch {
    /* keep '?' */
  }
  const commit = git(dir, ['rev-parse', '--short', 'HEAD']) ?? '';
  const dirty = commit !== '' && (git(dir, ['status', '--porcelain', '--', ...WATCHED]) ?? '') !== '';
  return { version, commit, dirty, fingerprint: fingerprint(dir) };
}

/** "pi-live-delivery 0.2.0 (2e7cc8f)", with "+" for uncommitted changes. */
export function formatBuild(b: BuildInfo): string {
  const c = b.commit ? ` (${b.commit}${b.dirty ? '+' : ''})` : '';
  return `pi-live-delivery ${b.version}${c}`;
}

/** Warning text when the files changed after pi loaded them, else undefined. */
export function staleWarning(loaded: BuildInfo, dir: string = EXTENSION_DIR): string | undefined {
  if (fingerprint(dir) <= loaded.fingerprint) return undefined;
  const now = readBuildInfo(dir);
  return `live-delivery wurde geändert, seit pi gestartet ist (geladen: ${formatBuild(loaded)}, auf der Platte: ${formatBuild(now)}). `
    + 'Der neue Stand wirkt erst nach einem Neustart von pi – in allen Tabs, sonst greift z. B. die Sperre nicht.';
}

#!/usr/bin/env node
/**
 * ld-status: show a live-delivery run outside pi, from the repo's .ld/state.json.
 *
 *   node bin/ld-status.ts [--watch] [path]
 *
 * --watch redraws when the state file changes (and every 15 s for the budget). Meant for a narrow
 * herdr pane next to pi; `/ld board` opens it there. Works in any terminal.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, watch } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { renderBoard, type RunState, type TagVersion } from '../src/core.ts';

const args = process.argv.slice(2);
const live = args.includes('--watch') || args.includes('-w');
const start = resolve(args.find((a) => !a.startsWith('-')) ?? process.cwd());

/** Nearest folder upwards with .ld/state.json, else with .git, else the start folder. */
function findRoot(dir: string): string {
  let gitRoot: string | undefined;
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, '.ld', 'state.json'))) return d;
    if (!gitRoot && existsSync(join(d, '.git'))) gitRoot = d;
    if (dirname(d) === d) return gitRoot ?? dir;
  }
}

const root = findRoot(start);
const file = join(root, '.ld', 'state.json');

function read(): RunState | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as RunState;
  } catch {
    return undefined;
  }
}

/** ld/v* tags in the repo (all runs): number, tag date, message. */
function tags(): TagVersion[] {
  try {
    const out = execFileSync('git', ['for-each-ref', '--format=%(refname:short)%09%(creatordate:unix)%09%(contents:subject)', 'refs/tags/ld/'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    });
    return out.split('\n').flatMap((line) => {
      const [ref, ts, subject] = line.split('\t');
      const n = /^ld\/v(\d+)$/.exec(ref ?? '')?.[1];
      return n ? [{ n: Number(n), at: Number(ts) * 1000, summary: subject ?? '' }] : [];
    });
  } catch {
    return [];
  }
}

const color = !!process.stdout.isTTY && !process.env.NO_COLOR && !args.includes('--no-color');

function draw(): void {
  const width = process.stdout.columns || 60;
  const lines = renderBoard(read(), Date.now(), { width, color, earlier: tags() });
  if (live) {
    const t = new Date();
    const stamp = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}`;
    const foot = `${root.split('/').pop()} · ${stamp} · Strg+C beendet`;
    process.stdout.write('\x1b[2J\x1b[H' + lines.join('\n') + `\n\n${color ? `\x1b[2m${foot}\x1b[0m` : foot}\n`);
  } else {
    process.stdout.write(lines.join('\n') + '\n');
  }
}

draw();
if (live) {
  let pending: ReturnType<typeof setTimeout> | undefined;
  const soon = () => {
    if (pending) clearTimeout(pending);
    pending = setTimeout(draw, 150);
  };
  try {
    watch(join(root, '.ld'), soon);
  } catch {
    /* .ld/ does not exist yet: the interval picks the run up */
  }
  setInterval(draw, 15_000);
  process.stdout.on('resize', soon);
}

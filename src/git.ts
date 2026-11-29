/**
 * git helpers for pi-live-delivery. All calls go through an injected `exec` so tests can use real
 * git in a temp dir and the extension can use `pi.exec`.
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

export interface ExecLike {
  (command: string, args: string[], options: { cwd: string; timeout?: number }): Promise<{ stdout: string; stderr: string; code: number }>;
}

export const TAG_PREFIX = 'ld/v';

export interface RepoCheck {
  isRepo: boolean;
  hasHead: boolean;
  dirty: boolean;
  root?: string;
}

async function git(exec: ExecLike, cwd: string, args: string[]) {
  return exec('git', args, { cwd, timeout: 20_000 });
}

export async function checkRepo(exec: ExecLike, cwd: string): Promise<RepoCheck> {
  const top = await git(exec, cwd, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return { isRepo: false, hasHead: false, dirty: false };
  const root = top.stdout.trim();
  const head = await git(exec, root, ['rev-parse', '--verify', '-q', 'HEAD']);
  const status = await git(exec, root, ['status', '--porcelain']);
  return { isRepo: true, hasHead: head.code === 0, dirty: status.stdout.trim().length > 0, root };
}

/** Keep the extension's own folder out of every commit without touching the user's .gitignore. */
export async function excludeStateDir(exec: ExecLike, root: string, fs: { appendIfMissing(path: string, line: string): void }) {
  const gitDir = await git(exec, root, ['rev-parse', '--git-common-dir']);
  if (gitDir.code !== 0) return;
  const dir = gitDir.stdout.trim();
  const abs = dir.startsWith('/') ? dir : `${root}/${dir}`;
  fs.appendIfMissing(`${abs}/info/exclude`, '.ld/');
}

export async function initRepo(exec: ExecLike, cwd: string): Promise<string | undefined> {
  const r = await git(exec, cwd, ['init', '-q']);
  return r.code === 0 ? undefined : r.stderr.trim() || 'git init fehlgeschlagen';
}

export async function commitAll(exec: ExecLike, root: string, message: string): Promise<{ committed: boolean; error?: string }> {
  const add = await git(exec, root, ['add', '-A']);
  if (add.code !== 0) return { committed: false, error: add.stderr.trim() };
  const staged = await git(exec, root, ['diff', '--cached', '--quiet']);
  if (staged.code === 0) return { committed: false };
  const c = await git(exec, root, ['commit', '-q', '-m', message]);
  if (c.code !== 0) return { committed: false, error: c.stderr.trim() || c.stdout.trim() || 'git commit fehlgeschlagen' };
  return { committed: true };
}

export async function tagExists(exec: ExecLike, root: string, tag: string): Promise<boolean> {
  const r = await git(exec, root, ['rev-parse', '--verify', '-q', `refs/tags/${tag}`]);
  return r.code === 0;
}

/**
 * Version numbers already tagged in this repo (`ld/v1`, `ld/v2`, …), ascending.
 * A new run continues after them so old versions stay untouched.
 */
export async function listVersionTags(exec: ExecLike, root: string): Promise<number[]> {
  const r = await git(exec, root, ['tag', '-l', `${TAG_PREFIX}*`]);
  if (r.code !== 0) return [];
  const nums = r.stdout.split('\n').map((l) => l.trim())
    .filter((l) => l.startsWith(TAG_PREFIX))
    .map((l) => l.slice(TAG_PREFIX.length))
    .filter((l) => /^\d+$/.test(l))
    .map(Number);
  return [...new Set(nums)].sort((a, b) => a - b);
}

export interface PublishResult {
  ok: boolean;
  error?: string;
  tag?: string;
  commit?: string;
  committed?: boolean;
  diffstat?: string;
}

/** Current HEAD commit, or undefined when the repo has no commit yet. */
export async function headCommit(exec: ExecLike, root: string): Promise<string | undefined> {
  const r = await git(exec, root, ['rev-parse', '--verify', '-q', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() || undefined : undefined;
}

/**
 * Commit everything, tag it `ld/v<n>` (annotated, message = summary), and report the diffstat
 * against `base`: the previous version's tag, or the commit the run started from. Without a base
 * the diffstat compares against the first parent (works for merge commits) or the empty tree.
 */
export async function publishVersion(exec: ExecLike, root: string, n: number, summary: string, base?: string): Promise<PublishResult> {
  const tag = `${TAG_PREFIX}${n}`;
  if (await tagExists(exec, root, tag)) {
    return {
      ok: false,
      error: `Tag ${tag} existiert schon. Lösche oder verschiebe keine ld/*-Tags – sie gehören zu gelieferten Versionen. `
        + 'Rufe ld_status auf und sag dem Nutzer Bescheid.',
    };
  }
  const c = await commitAll(exec, root, `ld: v${n} – ${summary}`);
  if (c.error) return { ok: false, error: c.error };
  const head = await git(exec, root, ['rev-parse', 'HEAD']);
  if (head.code !== 0) return { ok: false, error: 'kein Commit vorhanden (HEAD fehlt)' };
  const t = await git(exec, root, ['tag', '-a', tag, '-m', summary]);
  if (t.code !== 0) return { ok: false, error: t.stderr.trim() || 'git tag fehlgeschlagen' };
  let from = base;
  if (!from) {
    const parent = await git(exec, root, ['rev-parse', '--verify', '-q', `${tag}^{commit}^1`]);
    if (parent.code === 0) from = parent.stdout.trim();
  }
  let diffstat = '';
  if (from) {
    const d = await git(exec, root, ['diff', '--shortstat', from, tag]);
    diffstat = d.stdout.trim();
  } else {
    // Root commit: `git show` on an annotated tag would also print the tag object, and diff-tree
    // prints nothing for a root commit without `--root`.
    const d = await git(exec, root, ['diff-tree', '--root', '--shortstat', '--no-commit-id', '-r', tag]);
    diffstat = d.stdout.trim();
  }
  return { ok: true, tag, commit: head.stdout.trim(), committed: c.committed, diffstat: diffstat || 'keine Änderungen' };
}

/** Check out a version into a sibling worktree so it can be previewed without touching the main checkout. */
export async function worktreeFor(exec: ExecLike, root: string, n: number): Promise<{ path?: string; error?: string }> {
  const tag = `${TAG_PREFIX}${n}`;
  if (!(await tagExists(exec, root, tag))) return { error: `Tag ${tag} gibt es nicht` };
  const name = root.split('/').filter(Boolean).pop() ?? 'repo';
  const abs = resolve(root, '..', `${name}-ld-v${n}`);
  const list = await git(exec, root, ['worktree', 'list', '--porcelain']);
  // git reports canonical paths (macOS: /var -> /private/var), so compare resolved paths.
  // A worktree that does not exist yet cannot be resolved; its literal path is used then.
  const normalized = (p: string) => {
    const stripped = p.replace(/\/+$/, '');
    try {
      return realpathSync(stripped);
    } catch {
      return stripped;
    }
  };
  const existing = list.stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => normalized(l.slice(9)));
  if (existing.includes(normalized(abs))) return { path: abs };
  const add = await git(exec, root, ['worktree', 'add', '--detach', abs, tag]);
  if (add.code !== 0) return { error: add.stderr.trim() || 'git worktree add fehlgeschlagen' };
  return { path: abs };
}

// ── TDD helpers ──────────────────────────────────────────────────────────────

/** Paths with uncommitted changes (tracked or untracked), relative to the repo root. */
export async function changedPaths(exec: ExecLike, root: string): Promise<string[]> {
  const r = await git(exec, root, ['status', '--porcelain', '--untracked-files=all']);
  if (r.code !== 0) return [];
  return r.stdout.split('\n').filter((l) => l.length > 3).map((l) => {
    const p = l.slice(3);
    const arrow = p.indexOf(' -> ');
    return (arrow >= 0 ? p.slice(arrow + 4) : p).replace(/^"|"$/g, '');
  });
}

/** Commit exactly these paths (new or changed) and return the commit, or an error. */
export async function commitPaths(exec: ExecLike, root: string, paths: string[], message: string): Promise<{ commit?: string; error?: string }> {
  const add = await git(exec, root, ['add', '--', ...paths]);
  if (add.code !== 0) return { error: add.stderr.trim() || 'git add fehlgeschlagen' };
  const c = await git(exec, root, ['commit', '-q', '-m', message, '--', ...paths]);
  if (c.code !== 0) return { error: c.stderr.trim() || c.stdout.trim() || 'git commit fehlgeschlagen' };
  const head = await git(exec, root, ['rev-parse', 'HEAD']);
  return { commit: head.stdout.trim() };
}

/** Which of these paths differ between a commit and the working tree. */
export async function changedSince(exec: ExecLike, root: string, commit: string, paths: string[]): Promise<string[]> {
  const r = await git(exec, root, ['diff', '--name-only', commit, '--', ...paths]);
  return r.code === 0 ? r.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : [];
}

export interface TestRun {
  green: boolean;
  /** Last lines of stdout+stderr, for the agent. */
  tail: string;
}

/** Run the project's test command through the shell. */
export async function runTests(exec: ExecLike, root: string, command: string, timeout = 300_000): Promise<TestRun> {
  const r = await exec('sh', ['-c', command], { cwd: root, timeout });
  const out = `${r.stdout}\n${r.stderr}`.trim().split('\n');
  return { green: r.code === 0, tail: out.slice(-15).join('\n') };
}

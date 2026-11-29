import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkRepo, commitAll, excludeStateDir, initRepo, listVersionTags, publishVersion, worktreeFor, type ExecLike } from '../src/git.ts';

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};

const exec: ExecLike = async (command, args, options) => {
  const r = spawnSync(command, args, { cwd: options.cwd, env, encoding: 'utf8' });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.status ?? 1 };
};

const fsAdapter = {
  appendIfMissing(path: string, line: string) {
    const cur = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (!cur.split('\n').includes(line)) appendFileSync(path, (cur && !cur.endsWith('\n') ? '\n' : '') + line + '\n');
  },
};

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'ld-git-'));
}

test('checkRepo on a plain folder, then init, then first commit', async () => {
  const dir = tmp();
  assert.deepEqual(await checkRepo(exec, dir), { isRepo: false, hasHead: false, dirty: false });
  assert.equal(await initRepo(exec, dir), undefined);
  writeFileSync(join(dir, 'a.txt'), 'a');
  const c1 = await checkRepo(exec, dir);
  assert.equal(c1.isRepo, true);
  assert.equal(c1.hasHead, false);
  assert.equal(c1.dirty, true);
  assert.deepEqual(await commitAll(exec, dir, 'init'), { committed: true });
  const c2 = await checkRepo(exec, dir);
  assert.equal(c2.hasHead, true);
  assert.equal(c2.dirty, false);
  assert.deepEqual(await commitAll(exec, dir, 'nothing'), { committed: false });
  rmSync(dir, { recursive: true, force: true });
});

test('publishVersion tags versions, reports diffstat, refuses duplicates, ignores .ld/', async () => {
  const dir = tmp();
  await initRepo(exec, dir);
  await excludeStateDir(exec, dir, fsAdapter);
  await excludeStateDir(exec, dir, fsAdapter);
  const exclude = readFileSync(join(dir, '.git/info/exclude'), 'utf8');
  assert.equal(exclude.split('\n').filter((l) => l === '.ld/').length, 1);

  writeFileSync(join(dir, 'app.py'), 'print(1)\n');
  const v1 = await publishVersion(exec, dir, 1, 'erste Version');
  assert.equal(v1.ok, true, v1.error);
  assert.equal(v1.tag, 'ld/v1');
  assert.match(v1.diffstat ?? '', /1 file changed/);
  // annotated tag metadata must not leak into the diffstat
  assert.doesNotMatch(v1.diffstat ?? '', /^tag |Tagger:/m);

  // state dir must never be committed
  spawnSync('mkdir', ['-p', join(dir, '.ld')]);
  writeFileSync(join(dir, '.ld/plan.json'), '{}');
  writeFileSync(join(dir, 'app.py'), 'print(1)\nprint(2)\n');
  writeFileSync(join(dir, 'test_app.py'), 'def test(): pass\n');
  const v2 = await publishVersion(exec, dir, 2, 'mit Tests', 'ld/v1');
  assert.equal(v2.ok, true, v2.error);
  assert.match(v2.diffstat ?? '', /2 files changed/);
  const files = spawnSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8', env }).stdout;
  assert.doesNotMatch(files, /\.ld/);

  const dup = await publishVersion(exec, dir, 2, 'nochmal', 'ld/v1');
  assert.equal(dup.ok, false);
  assert.match(dup.error ?? '', /existiert schon/);
  assert.match(dup.error ?? '', /keine ld\/\*-Tags/);

  // publishing without changes still tags the current commit
  const v3 = await publishVersion(exec, dir, 3, 'nur Tag', 'ld/v2');
  assert.equal(v3.ok, true);
  assert.equal(v3.committed, false);
  assert.equal(v3.commit, v2.commit);

  const msg = spawnSync('git', ['tag', '-l', '--format=%(contents)', 'ld/v2'], { cwd: dir, encoding: 'utf8', env }).stdout.trim();
  assert.equal(msg, 'mit Tests');
  rmSync(dir, { recursive: true, force: true });
});

test('publishVersion diffs against a base commit and handles merge commits', async () => {
  const dir = tmp();
  await initRepo(exec, dir);
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  await commitAll(exec, dir, 'start');
  const base = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', env }).stdout.trim();
  // two commits since the run started: only a diff against the base sees both
  writeFileSync(join(dir, 'b.txt'), 'b\n');
  await commitAll(exec, dir, 'zwischendurch');
  writeFileSync(join(dir, 'c.txt'), 'c\n');
  const v = await publishVersion(exec, dir, 1, 'zwei Dateien', base);
  assert.equal(v.ok, true, v.error);
  assert.match(v.diffstat ?? '', /2 files changed/);

  // HEAD is a --no-ff merge (pier builder): without a base, diff against the first parent
  spawnSync('git', ['checkout', '-q', '-b', 'pier/x'], { cwd: dir, env });
  writeFileSync(join(dir, 'd.txt'), 'd\n');
  await commitAll(exec, dir, 'builder');
  spawnSync('git', ['checkout', '-q', '-'], { cwd: dir, env });
  spawnSync('git', ['merge', '-q', '--no-ff', '-m', 'merge', 'pier/x'], { cwd: dir, env });
  const m = await publishVersion(exec, dir, 2, 'gemergt');
  assert.equal(m.ok, true, m.error);
  assert.equal(m.committed, false);
  assert.match(m.diffstat ?? '', /1 file changed/);
  rmSync(dir, { recursive: true, force: true });
});

test('listVersionTags reports existing ld/v* tags ascending, ignores other tags and non-repos', async () => {
  const dir = tmp();
  await initRepo(exec, dir);
  writeFileSync(join(dir, 'a.txt'), 'v1');
  await publishVersion(exec, dir, 1, 'eins');
  writeFileSync(join(dir, 'a.txt'), 'v2');
  await publishVersion(exec, dir, 2, 'zwei', 'ld/v1');
  spawnSync('git', ['tag', 'other'], { cwd: dir, env });
  assert.deepEqual(await listVersionTags(exec, dir), [1, 2]);
  assert.deepEqual(await listVersionTags(exec, tmp()), []);
  rmSync(dir, { recursive: true, force: true });
});

test('worktreeFor checks out a tagged version beside the repo, idempotently', async () => {
  const parent = tmp();
  const dir = join(parent, 'proj');
  spawnSync('mkdir', ['-p', dir]);
  await initRepo(exec, dir);
  writeFileSync(join(dir, 'a.txt'), 'v1');
  await publishVersion(exec, dir, 1, 'eins');
  writeFileSync(join(dir, 'a.txt'), 'v2');
  await publishVersion(exec, dir, 2, 'zwei', 'ld/v1');

  const wt = await worktreeFor(exec, dir, 1);
  assert.equal(wt.error, undefined);
  assert.equal(wt.path, join(parent, 'proj-ld-v1'));
  assert.equal(readFileSync(join(wt.path!, 'a.txt'), 'utf8'), 'v1');
  const again = await worktreeFor(exec, dir, 1);
  assert.equal(again.path, wt.path);
  assert.match((await worktreeFor(exec, dir, 9)).error ?? '', /gibt es nicht/);
  rmSync(parent, { recursive: true, force: true });
});

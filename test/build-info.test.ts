import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatBuild, readBuildInfo, staleWarning } from '../src/build-info.ts';
import { fakeExtension, touchLater } from './fixtures.ts';

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};

test('readBuildInfo: version, commit and dirty flag', () => {
  const dir = fakeExtension();
  assert.equal(formatBuild(readBuildInfo(dir)), 'pi-live-delivery 9.9.9');
  spawnSync('git', ['init', '-q'], { cwd: dir, env });
  spawnSync('git', ['add', '-A'], { cwd: dir, env });
  spawnSync('git', ['commit', '-q', '-m', 'x'], { cwd: dir, env });
  const b = readBuildInfo(dir);
  assert.match(formatBuild(b), /^pi-live-delivery 9\.9\.9 \([0-9a-f]{7,}\)$/);
  writeFileSync(join(dir, 'src/index.ts'), 'export const x = 1;\n');
  assert.match(formatBuild(readBuildInfo(dir)), /\+\)$/);
  rmSync(dir, { recursive: true, force: true });
});

test('staleWarning only after the loaded files changed', () => {
  const dir = fakeExtension();
  const loaded = readBuildInfo(dir);
  assert.equal(staleWarning(loaded, dir), undefined);
  touchLater(join(dir, 'src/neu.ts'));
  assert.match(staleWarning(loaded, dir) ?? '', /seit pi gestartet ist.*Neustart von pi/);
  rmSync(dir, { recursive: true, force: true });
});

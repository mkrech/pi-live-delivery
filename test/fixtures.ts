/** Shared test fixtures (not a test file itself). */
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Write a file with an mtime safely after anything loaded before (no same-millisecond flakes). */
export function touchLater(path: string, content = 'export {};\n'): void {
  writeFileSync(path, content);
  const later = new Date(Date.now() + 5_000);
  utimesSync(path, later, later);
}

export function fakeExtension(version = '9.9.9'): string {
  const dir = mkdtempSync(join(tmpdir(), 'ld-build-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
  writeFileSync(join(dir, 'src/index.ts'), 'export {};\n');
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(dir, 'src/index.ts'), past, past);
  utimesSync(join(dir, 'package.json'), past, past);
  return dir;
}


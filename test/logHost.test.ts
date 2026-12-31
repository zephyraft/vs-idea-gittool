import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ctx } from '../src/context';
import { Repository } from '../src/git/repository';
import { CancelledError } from '../src/host/webviewHost';
import { EMPTY_FILTERS } from '../src/features/log/filters';
import { parseBlamePorcelain } from '../src/features/log/annotate';
import { parseNameStatus } from '../src/features/log/details';
import { LogTab, parseDate, remoteWebUrl } from '../src/features/log/logTab';

test('a delayed details request cannot read a previous branch in the primary repository', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'log-switch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repositories = ['primary', 'secondary'].map(name => {
    const root = join(dir, name);
    execFileSync('git', ['init', '-q', '-b', 'main', root]);
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', name], { cwd: root });
    return new Repository(root, join(root, '.git'), join(root, '.git'));
  });
  const [primary, secondary] = repositories;
  const repos = { repositories, get: (root: string) => repositories.find(r => r.root === root), onDidChangeRepository() {}, onDidChangeRepositories() {} };
  const options = { sort: 'topo' as const, firstParent: false };
  const tab = new LogTab({ repos } as unknown as Ctx, primary, { root: primary.root, mode: 'log', multi: true, filters: EMPTY_FILTERS, options });
  t.after(() => {
    tab.dispose();
    repositories.forEach(repo => repo.dispose());
  });
  await Promise.all(repositories.map(repo => repo.refresh()));
  const show = (repo: Repository) => tab.setFilters({ ...EMPTY_FILTERS, branches: ['main'], branchRoots: [repo.root] }, options);
  const previous = await show(secondary);
  const hash = secondary.info.headHash!;
  const switching = show(primary);
  await assert.rejects(tab['details']([hash], false, previous.gen), CancelledError);
  const current = await switching;
  await assert.rejects(tab['details']([hash]), CancelledError);
  const result = await tab['details']([primary.info.headHash!], false, current.gen);
  assert.equal(result.details[0].root, primary.root);
});

test('remote URLs map to web URLs', () => {
  assert.equal(remoteWebUrl('git@github.com:detachhead/rebased.git'), 'https://github.com/detachhead/rebased');
  assert.equal(remoteWebUrl('https://github.com/detachhead/rebased.git'), 'https://github.com/detachhead/rebased');
  assert.equal(remoteWebUrl('ssh://git@gitlab.com/a/b.git'), 'https://gitlab.com/a/b');
  assert.equal(remoteWebUrl('/local/path'), undefined);
});

test('parses dates for the Date filter', () => {
  assert.equal(parseDate('2026-06-01'), Date.parse('2026-06-01') / 1000);
  const rel = parseDate('3 days ago')!;
  assert.ok(Math.abs(Date.now() / 1000 - 3 * 86400 - rel) < 5);
  assert.equal(parseDate('nonsense'), undefined);
});

test('parses name-status with renames', () => {
  const c = parseNameStatus('/r', 'M\0a.txt\0R100\0old.txt\0new.txt\0D\0gone.txt\0');
  assert.deepEqual(c, [
    { root: '/r', path: 'a.txt', status: 'M' },
    { root: '/r', path: 'new.txt', oldPath: 'old.txt', status: 'R' },
    { root: '/r', path: 'gone.txt', status: 'D' },
  ]);
});

test('parses git blame --porcelain of this repository', () => {
  const out = execSync('git blame --porcelain HEAD -- package.json', { encoding: 'utf8' });
  const r = parseBlamePorcelain(out);
  const lines = execSync('git show HEAD:package.json', { encoding: 'utf8' }).split('\n').length - 1;
  assert.equal(r.lines.length, lines);
  assert.ok(r.lines.every(l => l && l.author && l.authorTime > 0 && l.summary));
});

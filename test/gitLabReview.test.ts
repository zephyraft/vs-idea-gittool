import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitLabProjectOrigin, loadMergeRequestDiff, matchesProjectRemote, mergeRequestWebUrl, parseGitLabOrigin, parseGitLabRemote, parseMergeRequestLink } from '../src/features/log/gitLabReview';
import { Repository } from '../src/git/repository';

test('matches a GitLab MR to its target project over HTTP or SSH', () => {
  const link = parseMergeRequestLink('https://code.example.com:8443/group/sub/project/-/merge_requests/42/diffs?view=parallel#file')!;
  assert.deepEqual(link, { origin: 'https://code.example.com:8443', project: 'group/sub/project', iid: '42' });
  assert.ok(matchesProjectRemote(link, 'https://user@code.example.com:8443/group/sub/project.git'));
  assert.ok(matchesProjectRemote(link, 'git@code.example.com:group/sub/project.git'));
  assert.ok(matchesProjectRemote(link, 'ssh://git@code.example.com:2222/group/sub/project.git'));
  assert.ok(!matchesProjectRemote(link, 'https://code.example.com/group/sub/project.git'));
  assert.ok(!matchesProjectRemote(link, 'git@code.example.com:fork/project.git'));
  assert.ok(!matchesProjectRemote(link, 'git@other.example.com:group/sub/project.git'));
  assert.equal(parseMergeRequestLink('https://code.example.com/group/project/-/merge_requests/0'), undefined);
  assert.equal(parseMergeRequestLink('https://user:secret@code.example.com/group/project/-/merge_requests/42'), undefined);
});

test('accepts legacy self-managed GitLab MR links over HTTP with a custom port', () => {
  const link = parseMergeRequestLink('http://192.0.2.10:10580/group/project/merge_requests/1')!;
  assert.deepEqual(link, { origin: 'http://192.0.2.10:10580', project: 'group/project', iid: '1' });
  assert.ok(matchesProjectRemote(link, 'http://192.0.2.10:10580/group/project.git'));
  assert.ok(!matchesProjectRemote(link, 'http://192.0.2.10:10581/group/project.git'));
});

test('derives the current project from its remote and supports a configured GitLab server alias', () => {
  const remote = 'ssh://git@ssh.example.com:2222/group/sub/project.git';
  assert.deepEqual(parseGitLabRemote(remote), {
    origin: 'https://ssh.example.com', hostname: 'ssh.example.com', project: 'group/sub/project', serverKey: 'ssh://ssh.example.com:2222',
  });
  const origin = parseGitLabOrigin(' http://192.0.2.10:10580/ ')!;
  assert.equal(origin, 'http://192.0.2.10:10580');
  assert.equal(parseGitLabOrigin('https://user:secret@code.example.com'), undefined);
  assert.equal(parseGitLabOrigin('https://code.example.com/group/project'), undefined);
  const link = { origin, project: 'group/sub/project' };
  assert.ok(!matchesProjectRemote(link, remote));
  assert.ok(matchesProjectRemote(link, remote, origin));
});

test('resolves separate configured GitLab servers and gives an exact endpoint priority', () => {
  const servers = {
    'ssh://ssh.example.com:2222': 'http://code.example.com:10580/',
    'ssh.example.com': 'https://fallback.example.com',
    'another.example.com': 'https://gitlab.example.net',
    'https://unknown.example.com': 'https://invalid.example.com/project',
  };
  assert.equal(gitLabProjectOrigin(parseGitLabRemote('ssh://git@ssh.example.com:2222/group/project.git')!, servers), 'http://code.example.com:10580');
  assert.equal(gitLabProjectOrigin(parseGitLabRemote('git@ssh.example.com:group/project.git')!, servers), 'https://fallback.example.com');
  assert.equal(gitLabProjectOrigin(parseGitLabRemote('https://another.example.com/team/repo.git')!, servers), 'https://gitlab.example.net');
  assert.equal(gitLabProjectOrigin(parseGitLabRemote('https://unknown.example.com/team/repo.git')!, servers), 'https://unknown.example.com');
});

test('opens the MR web URL for the selected project and preserves legacy GitLab paths', () => {
  const project = { origin: 'http://code.example.com:10580', project: 'group/project' };
  const legacy = `${project.origin}/group/project/merge_requests/42`;
  const fallback = `${project.origin}/group/project/-/merge_requests/42`;
  assert.equal(mergeRequestWebUrl(project, '42', legacy), legacy);
  assert.equal(mergeRequestWebUrl(project, '42', fallback), fallback);
  assert.equal(mergeRequestWebUrl(project, '42'), fallback);
  assert.equal(mergeRequestWebUrl(project, '42', `${project.origin}/other/project/merge_requests/42`), fallback);
  assert.equal(mergeRequestWebUrl(project, '42', `${project.origin}/group/project/merge_requests/41`), fallback);
  assert.equal(mergeRequestWebUrl(project, '42', 'https://other.example.com/group/project/merge_requests/42'), fallback);
});

test('compares a fork MR head with the remote target merge base without changing the checkout', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ideagittool-mr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const upstream = join(dir, 'upstream');
  const checkout = join(dir, 'checkout');
  const git = (cwd: string, ...args: string[]) => execFileSync(
    'git', ['-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', '-c', 'commit.gpgSign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();

  git(dir, 'init', upstream);
  git(upstream, 'checkout', '-b', 'release/main');
  git(upstream, 'commit', '--allow-empty', '-m', 'original target');
  const checkoutHead = git(upstream, 'rev-parse', 'HEAD');
  git(dir, 'clone', upstream, checkout);
  writeFileSync(join(upstream, 'before.txt'), 'rename me\n');
  writeFileSync(join(upstream, 'change.txt'), 'base\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-m', 'MR fork point');
  const base = git(upstream, 'rev-parse', 'HEAD');

  writeFileSync(join(upstream, 'target-only.txt'), 'target only\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-m', 'target has advanced');
  git(upstream, 'checkout', '--detach', base);
  git(upstream, 'mv', 'before.txt', 'after.txt');
  writeFileSync(join(upstream, 'change.txt'), 'source\n');
  git(upstream, 'commit', '-am', 'MR changes');
  const source = git(upstream, 'rev-parse', 'HEAD');
  git(upstream, 'update-ref', 'refs/merge-requests/42/head', source);

  writeFileSync(join(checkout, 'change.txt'), 'uncommitted\n');
  git(checkout, 'add', '.');
  writeFileSync(join(checkout, 'change.txt'), 'unstaged\n');
  const status = git(checkout, 'status', '--porcelain');
  const gitDir = join(checkout, '.git');
  const repo = new Repository(checkout, gitDir, gitDir);
  t.after(() => repo.dispose());

  const diff = await loadMergeRequestDiff(repo, 'origin', '42', 'release/main');
  assert.deepEqual([diff.left, diff.right], [base, source]);
  assert.deepEqual(diff.changes, [
    { root: checkout, path: 'after.txt', oldPath: 'before.txt', status: 'R' },
    { root: checkout, path: 'change.txt', status: 'M' },
  ]);
  assert.equal(git(checkout, 'status', '--porcelain'), status);
  assert.equal(git(checkout, 'rev-parse', 'HEAD', 'origin/release/main'), `${checkoutHead}\n${checkoutHead}`);
  assert.equal(git(checkout, 'for-each-ref', 'refs/ideagittool/review'), '');

  await assert.rejects(loadMergeRequestDiff(repo, 'origin', '99', 'release/main'), /couldn't find remote ref/);
  git(upstream, 'update-ref', '-d', 'refs/merge-requests/42/head');
  assert.deepEqual(await loadMergeRequestDiff(repo, 'origin', '42', 'release/main', undefined, { base, head: source }), diff);
  assert.equal(git(checkout, 'for-each-ref', 'refs/ideagittool/review'), '');
});

import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { Ctx } from '../../context';
import type { Repository } from '../../git/repository';
import { input, withProgress } from '../../host/ui';
import { CancelledError } from '../../host/webviewHost';
import { translate } from '../../shared/l10n';
import type { MergeRequestReview } from '../../shared/logProtocol';
import { parseNameStatus } from './details';

interface GitLabProject {
  origin: string;
  project: string;
}

interface MergeRequestLink extends GitLabProject {
  iid: string;
}

interface GitLabRemote extends GitLabProject {
  hostname: string;
  serverKey: string;
}

interface MergeRequest {
  iid: string;
  title: string;
  sourceBranch: string;
  targetBranch: string;
  webUrl?: string;
  state?: string;
  revisions?: { base: string; head: string };
}

function validProject(project: string | undefined): project is string {
  return !!project && /^[\w.-]+(?:\/[\w.-]+)+$/.test(project) && !project.split('/').some(part => part === '.' || part === '..');
}

function decodePath(path: string): string | undefined {
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

export function parseMergeRequestLink(value: string): MergeRequestLink | undefined {
  const url = parseUrl(value.trim());
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
  const path = url.pathname.replace('/-/merge_requests/', '/merge_requests/');
  const match = /^\/(.+)\/merge_requests\/([1-9]\d*)(?:\/.*)?$/.exec(path);
  if (!match) return;
  const project = decodePath(match[1]);
  if (!validProject(project)) return;
  return { origin: url.origin, project, iid: match[2] };
}

export function parseGitLabRemote(value: string): GitLabRemote | undefined {
  const scp = /^(?:[^@/:]+@)?(\[[^\]]+\]|[^:/]+):([^/].*|\/[^/].*)$/.exec(value);
  const candidate = scp ? `ssh://${scp[1]}/${scp[2].replace(/^\//, '')}` : value;
  const url = parseUrl(candidate);
  if (!url?.hostname || !['ssh:', 'https:', 'http:'].includes(url.protocol)) return;
  const project = decodePath(url.pathname.replace(/^\//, '').replace(/\/$/, '').replace(/\.git$/, ''));
  if (!validProject(project)) return;
  const ssh = url.protocol === 'ssh:';
  return { project, hostname: url.hostname, origin: ssh ? `https://${url.hostname}` : url.origin, serverKey: ssh ? `ssh://${url.host}` : url.origin };
}

export function matchesProjectRemote(link: GitLabProject, value: string, configuredOrigin?: string): boolean {
  const remote = parseGitLabRemote(value);
  if (!remote || remote.project.toLowerCase() !== link.project.toLowerCase()) return false;
  if (configuredOrigin === link.origin || remote.origin === link.origin) return true;
  return remote.serverKey.startsWith('ssh:') && remote.hostname === new URL(link.origin).hostname;
}

export function parseGitLabOrigin(value: string): string | undefined {
  const url = parseUrl(value.trim());
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
  return url.origin;
}

export function gitLabProjectOrigin(remote: GitLabRemote, servers: Record<string, string>): string {
  for (const key of [remote.serverKey, remote.hostname]) {
    const entry = Object.hasOwn(servers, key) ? servers[key] : undefined;
    if (typeof entry !== 'string') continue;
    const origin = parseGitLabOrigin(entry);
    if (origin) return origin;
  }
  return remote.origin;
}

export function mergeRequestWebUrl(project: GitLabProject, iid: string, candidate?: string): string {
  if (candidate) {
    const link = parseMergeRequestLink(candidate);
    if (link && link.origin === project.origin && link.project.toLowerCase() === project.project.toLowerCase() && link.iid === iid) {
      return new URL(candidate.trim()).href;
    }
  }
  return `${project.origin}/${project.project}/-/merge_requests/${iid}`;
}

const tokenKey = (origin: string) => `gitlabReview.token:${origin}`;
const remoteKey = (repo: Repository) => `gitlabReview.remote:${repo.root}`;
const legacyServerPrefix = 'gitlabReview.server:';
const gitLabConfiguration = () => vscode.workspace.getConfiguration('ideagittool.gitLab');

function legacyServers(ctx: Ctx) {
  return ctx.extension.globalState.keys().flatMap(key => {
    if (!key.startsWith(legacyServerPrefix)) return [];
    const value = ctx.extension.globalState.get<string>(key);
    const origin = typeof value === 'string' && parseGitLabOrigin(value);
    return origin ? [{ key, endpoint: key.slice(legacyServerPrefix.length), origin }] : [];
  });
}

function configuredServers(ctx: Ctx): Record<string, string> {
  return {
    ...Object.fromEntries(legacyServers(ctx).map(entry => [entry.endpoint, entry.origin])),
    ...gitLabConfiguration().get<Record<string, string>>('servers', {}),
  };
}

async function migrateLegacyServers(ctx: Ctx) {
  const legacy = legacyServers(ctx);
  if (!legacy.length) return;
  const config = gitLabConfiguration();
  const saved = config.inspect<Record<string, string>>('servers')?.globalValue ?? {};
  const additions = legacy.filter(({ endpoint }) => {
    const hostname = parseUrl(endpoint)?.hostname;
    return !Object.hasOwn(saved, endpoint) && !(hostname && Object.hasOwn(saved, hostname));
  });
  if (additions.length) {
    const migrated = Object.fromEntries(additions.map(entry => [entry.endpoint, entry.origin]));
    await config.update('servers', { ...migrated, ...saved }, vscode.ConfigurationTarget.Global);
  }
  await Promise.all(legacy.map(({ key }) => ctx.extension.globalState.update(key, undefined)));
}

function promptToken(origin: string, configure = false) {
  const prompt = origin.startsWith('https:')
    ? translate('Enter a personal access token with the read_api scope.')
    : translate('Enter a personal access token with the read_api scope. This HTTP connection sends the token unencrypted.');
  return input({
    title: translate('GitLab Access Token for {0}', origin),
    prompt: configure ? `${prompt} ${translate('Leave blank to clear the saved token and use anonymous access.')}` : prompt,
    password: true,
    validateInput: text => configure || text.trim() ? undefined : translate('Enter a GitLab access token.'),
  });
}

async function requestMergeRequests(ctx: Ctx, project: GitLabProject, suffix: string, error: (status: number) => string) {
  const endpoint = `${project.origin}/api/v4/projects/${encodeURIComponent(project.project)}/merge_requests${suffix}`;
  const secret = tokenKey(project.origin);
  const request = (accessToken?: string) =>
    fetch(endpoint, {
      headers: accessToken ? { 'PRIVATE-TOKEN': accessToken } : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    }).catch(() => {
      throw new Error(translate('Could not connect to GitLab at {0}.', project.origin));
    });
  const savedToken = await ctx.extension.secrets.get(secret);
  let response = await request(savedToken);
  if (savedToken && [401, 403, 404].includes(response.status)) response = await request();
  if ([401, 403, 404].includes(response.status)) {
    const value = (await promptToken(project.origin)).trim();
    response = await request(value);
    if (response.ok) await ctx.extension.secrets.store(secret, value);
  }
  if (!response.ok) throw new Error(error(response.status));
  return response;
}

function readMergeRequest(value: unknown, fallbackIid?: string): MergeRequest | undefined {
  const data = value as { iid?: unknown; source_branch?: unknown; target_branch?: unknown; title?: unknown; state?: unknown; web_url?: unknown; diff_refs?: { base_sha?: unknown; head_sha?: unknown } } | null;
  const iid = typeof data?.iid === 'number' || typeof data?.iid === 'string' ? String(data.iid) : fallbackIid ?? '';
  if (!/^[1-9]\d*$/.test(iid) || typeof data?.source_branch !== 'string' || typeof data.target_branch !== 'string' || typeof data.title !== 'string') return;
  const { base_sha: base, head_sha: head } = data.diff_refs ?? {};
  const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
  const revisions = typeof base === 'string' && typeof head === 'string' && sha.test(base) && sha.test(head) ? { base, head } : undefined;
  return {
    iid, sourceBranch: data.source_branch, targetBranch: data.target_branch, title: data.title, revisions,
    state: typeof data.state === 'string' ? data.state : undefined,
    webUrl: typeof data.web_url === 'string' ? data.web_url : undefined,
  };
}

async function loadMergeRequest(ctx: Ctx, link: MergeRequestLink) {
  const response = await requestMergeRequests(ctx, link, `/${link.iid}`, status => translate('Could not read GitLab merge request !{0} (HTTP {1}).', link.iid, status));
  const mr = readMergeRequest(await response.json(), link.iid);
  if (!mr) throw new Error(translate('GitLab did not return the merge request branches.'));
  return mr;
}

async function reviewChanges(repo: Repository, left: string, right: string) {
  const changes = parseNameStatus(repo.root, await repo.execText(['diff', '--no-ext-diff', '--name-status', '-z', '-M', left, right, '--'], { quiet: true }));
  return { details: [], changes, left, right };
}

export async function loadMergeRequestDiff(repo: Repository, remote: string, iid: string, targetBranch: string, token?: vscode.CancellationToken, revisions?: MergeRequest['revisions']) {
  const targetRef = `refs/heads/${targetBranch}`;
  if (!/^[1-9]\d*$/.test(iid) || (await repo.exec(['check-ref-format', targetRef], { quiet: true, allowFailure: true })).exitCode !== 0) {
    throw new Error(translate('GitLab did not return a valid merge request target branch.'));
  }
  const prefix = `refs/ideagittool/review/${randomUUID()}`;
  const target = `${prefix}/target`;
  const source = `${prefix}/source`;
  // Older Git versions need --append to preserve existing FETCH_HEAD entries.
  const help = await repo.execText(['fetch', '-h'], { quiet: true, allowFailure: true });
  const fetchHead = help.includes('write-fetch-head') ? '--no-write-fetch-head' : '--append';
  if (token?.isCancellationRequested) throw new CancelledError();
  try {
    const refspecs: string[] = [];
    if (revisions) {
      for (const [hash, ref] of [[revisions.base, target], [revisions.head, source]]) {
        const present = await repo.exec(['cat-file', '-e', `${hash}^{commit}`], { quiet: true, allowFailure: true });
        if (present.exitCode !== 0) refspecs.push(`${hash}:${ref}`);
      }
    } else {
      refspecs.push(`${targetRef}:${target}`, `refs/merge-requests/${iid}/head:${source}`);
    }
    if (token?.isCancellationRequested) throw new CancelledError();
    if (refspecs.length) {
      await repo.exec([
        'fetch', fetchHead, '--no-tags', '--no-prune', '--no-prune-tags', '--no-recurse-submodules', '--no-auto-gc', '--refmap=',
        '--', remote, ...refspecs,
      ], { token });
    }
    if (token?.isCancellationRequested) throw new CancelledError();
    if (revisions) return await reviewChanges(repo, revisions.base, revisions.head);
    const right = (await repo.execText(['rev-parse', '--verify', `${source}^{commit}`], { quiet: true })).trim();
    const base = await repo.exec(['merge-base', target, right], { quiet: true, allowFailure: true });
    if (base.exitCode === 1) {
      throw new Error(repo.info.shallow
        ? translate('No merge base was found. Unshallow the repository and try again.')
        : translate('The merge request source and target have no common ancestor.'));
    }
    if (base.exitCode !== 0) throw new Error(base.stderr.trim());
    const left = base.stdout.trim();
    return await reviewChanges(repo, left, right);
  } finally {
    await repo.exec(['update-ref', '--stdin'], { input: `delete ${target}\ndelete ${source}\n`, quiet: true });
  }
}

async function selectGitLabProject(ctx: Ctx, repo: Repository) {
  const servers = configuredServers(ctx);
  const remotes = repo.remotes.flatMap(remote => {
    const parsed = parseGitLabRemote(remote.fetchUrl);
    if (!parsed) return [];
    const origin = gitLabProjectOrigin(parsed, servers);
    return [{ label: remote.name, description: `${origin}/${parsed.project}`, origin, project: parsed.project }];
  });
  if (!remotes.length) throw new Error(translate('Add a GitLab remote to {0} to see its merge requests.', repo.name));
  const savedRemote = ctx.extension.workspaceState.get<string>(remoteKey(repo));
  const preferred = remotes.find(remote => remote.label === savedRemote);
  const choices = preferred ? [preferred, ...remotes.filter(remote => remote !== preferred)] : remotes;
  const selected = choices.length === 1 ? choices[0] : await vscode.window.showQuickPick(choices, {
    title: translate('Select the GitLab Target Remote'),
  });
  if (!selected) return;
  if (selected.label !== savedRemote) await ctx.extension.workspaceState.update(remoteKey(repo), selected.label);
  return { origin: selected.origin, project: selected.project, remote: selected.label };
}

async function manageGitLabTokens(ctx: Ctx) {
  await ctx.repos.ready();
  const servers = configuredServers(ctx);
  const origins = new Set<string>();
  for (const value of Object.values(servers)) {
    const origin = typeof value === 'string' && parseGitLabOrigin(value);
    if (origin) origins.add(origin);
  }
  for (const repo of ctx.repos.repositories) {
    for (const remote of repo.remotes) {
      const parsed = parseGitLabRemote(remote.fetchUrl);
      if (parsed) origins.add(gitLabProjectOrigin(parsed, servers));
    }
  }
  let origin: string | undefined;
  if (origins.size) {
    const entries: (vscode.QuickPickItem & { origin?: string })[] = [...origins].sort().map(origin => ({ label: origin, origin }));
    entries.push({ label: translate('Enter another GitLab server…'), alwaysShow: true });
    const picked = await vscode.window.showQuickPick(entries, { title: translate('Manage GitLab Access Tokens'), ignoreFocusOut: true });
    if (!picked) return;
    origin = picked.origin;
  }
  if (!origin) {
    const value = await input({
      title: translate('GitLab Server URL'),
      validateInput: text => parseGitLabOrigin(text) ? undefined : translate('Enter a GitLab server URL with http:// or https://, including its port if needed.'),
    });
    origin = parseGitLabOrigin(value);
    if (!origin) return;
  }
  const value = (await promptToken(origin, true)).trim();
  if (value) await ctx.extension.secrets.store(tokenKey(origin), value);
  else await ctx.extension.secrets.delete(tokenKey(origin));
}

async function pickMergeRequest(ctx: Ctx, project: GitLabProject): Promise<MergeRequest | undefined> {
  type Item = vscode.QuickPickItem & { mr?: MergeRequest };
  const items: Item[] = [];
  const more: Item = { label: translate('Load more merge requests…'), alwaysShow: true };
  const states = new Map([
    ['opened', translate('Open merge request')],
    ['merged', translate('Merged merge request')],
    ['closed', translate('Closed merge request')],
    ['locked', translate('Locked')],
  ]);
  const perPage = 50;
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    const query = `?scope=all&state=all&order_by=updated_at&sort=desc&per_page=${perPage}&page=${page}`;
    const response = await withProgress(translate('Loading merge requests for {0}…', project.project), () =>
      requestMergeRequests(ctx, project, query, status => translate('Could not read GitLab merge requests for {0} (HTTP {1}).', project.project, status)),
      { location: 'window' },
    );
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw new Error(translate('GitLab did not return a merge request list.'));
    for (const value of data) {
      const mr = readMergeRequest(value);
      if (!mr || seen.has(mr.iid)) continue;
      seen.add(mr.iid);
      items.push({
        label: `!${mr.iid} ${mr.title}`,
        description: mr.state ? (states.get(mr.state) ?? mr.state) : undefined,
        detail: translate('{0} into {1}', mr.sourceBranch, mr.targetBranch),
        mr,
      });
    }
    const next = response.headers.get('x-next-page');
    const hasMore = next === null ? data.length === perPage : Number(next) > page;
    if (!items.length && !hasMore) {
      void vscode.window.showInformationMessage(translate('No merge requests found in {0}.', project.project));
      return;
    }
    const picked = await vscode.window.showQuickPick(hasMore ? [...items, more] : items, {
      title: translate('GitLab Merge Requests for {0}', project.project),
      placeHolder: translate('Search by merge request number, title, or branch'),
      matchOnDetail: true,
      matchOnDescription: true,
      ignoreFocusOut: true,
    });
    if (picked !== more) return picked?.mr;
  }
}

export function registerGitLabReview(ctx: Ctx, showReview: (review: MergeRequestReview) => Promise<void>) {
  const settingsReady = migrateLegacyServers(ctx).catch((error: unknown) => console.error(error));

  async function pickRepo(arg?: { root?: string }) {
    await ctx.repos.ready();
    return arg?.root ? ctx.repos.get(arg.root) : ctx.repos.pick();
  }

  async function openReview(repo: Repository, remote: string, mr: MergeRequest, url: string) {
    const { iid, title, sourceBranch, targetBranch, state, revisions } = mr;
    const historical = state === 'merged' || state === 'closed';
    const diff = await withProgress(translate('Loading GitLab Merge Request !{0}…', iid), async (_progress, token) => {
      try {
        return await loadMergeRequestDiff(repo, remote, iid, targetBranch, token, historical ? revisions : undefined);
      } catch (error) {
        if (token.isCancellationRequested) throw new CancelledError();
        throw error;
      }
    });
    await showReview({ iid, root: repo.root, title, sourceBranch, targetBranch, url, diff });
  }

  ctx.command('ideagittool.gitLabReview', async (arg?: { root?: string }) => {
    await settingsReady;
    const repo = await pickRepo(arg);
    if (!repo) return;
    const project = await selectGitLabProject(ctx, repo);
    if (!project) return;
    let mr = await pickMergeRequest(ctx, project);
    if (!mr) return;
    const listedUrl = mr.webUrl;
    if ((mr.state === 'merged' || mr.state === 'closed') && !mr.revisions) {
      mr = await loadMergeRequest(ctx, { ...project, iid: mr.iid });
    }
    await openReview(repo, project.remote, mr, mergeRequestWebUrl(project, mr.iid, mr.webUrl ?? listedUrl));
  });

  ctx.command('ideagittool.gitLabReview.configure', async () => {
    await settingsReady;
    return vscode.commands.executeCommand('workbench.action.openSettings', '@id:ideagittool.gitLab.servers');
  });

  ctx.command('ideagittool.gitLabReview.manageTokens', async () => {
    await settingsReady;
    await manageGitLabTokens(ctx);
  });

  ctx.command('ideagittool.gitLabReview.openLink', async () => {
    await settingsReady;
    await ctx.repos.ready();
    const value = await input({
      title: translate('Review GitLab Merge Request'),
      placeHolder: 'https://gitlab.example.com/group/project/-/merge_requests/123',
      validateInput: text => parseMergeRequestLink(text) ? undefined : translate('Enter a GitLab merge request URL.'),
    });
    const link = parseMergeRequestLink(value);
    if (!link) throw new Error(translate('Enter a GitLab merge request URL.'));
    const servers = configuredServers(ctx);
    const remotes = ctx.repos.repositories.flatMap(repo => repo.remotes.flatMap(remote => {
      const parsed = parseGitLabRemote(remote.fetchUrl);
      if (!parsed || !matchesProjectRemote(link, remote.fetchUrl, gitLabProjectOrigin(parsed, servers))) return [];
      return [{ label: `${repo.name} · ${remote.name}`, description: repo.root, repo, remote: remote.name }];
    }));
    if (!remotes.length) throw new Error(translate('No Git remote for {0} was found in the workspace. Add the merge request target project as a remote.', link.project));
    const selected = remotes.length === 1 ? remotes[0] : await vscode.window.showQuickPick(remotes, { title: translate('Select the GitLab Target Remote') });
    if (!selected) return;
    const mr = await loadMergeRequest(ctx, link);
    if (!ctx.extension.workspaceState.get<string>(remoteKey(selected.repo))) {
      await ctx.extension.workspaceState.update(remoteKey(selected.repo), selected.remote);
    }
    await openReview(selected.repo, selected.remote, mr, mergeRequestWebUrl(link, link.iid, value));
  });
}

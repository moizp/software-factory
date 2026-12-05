import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GitHubAPI } from '../github-integration';
import { ChangeResult } from './run';
import { RunWorktree } from './worktree';

/**
 * F6-5b, change mode: a finished change becomes a branch on the remote and a draft pull request that carries the real
 * diff summary, the checks that ran and the checks left to a person. The pull request text is checked with the same gate
 * CI runs before anything is pushed. The push token is used here, by the orchestrator, never by the builder (which has
 * no token and no network tool). The branch is pushed once and never forced; the pull request is a draft, so a person
 * decides when it is ready.
 */

const BRANCH = /^(feature|fix|enhancement|chore)\/[a-z0-9][a-z0-9-]{2,60}$/;

export const branchSlug = (text: string): string =>
  text.toLowerCase().replace(/^[a-z]+(\([a-z0-9-]+\))?!?:\s*/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '') || 'change';

export interface PullRequestRequest {
  owner: string;
  repo: string;
  title: string;
  body: string;
  head: string;
  base: string;
  draft: true;
}
export type OpenPullRequest = (req: PullRequestRequest) => Promise<{ number: number; url: string }>;

export interface RulesReport { ok: boolean; output: string }

export interface PublishOptions {
  wt: RunWorktree;
  result: ChangeResult;
  /** Conventional title, `feat: add the invoice total`. */
  title: string;
  /** What the change is and why, in plain words, for the What section. */
  summary: string;
  repo: { owner: string; repo: string };
  base?: string;
  /** The branch name on the remote. Default: `feature/<slug of the title>`. */
  remoteBranch?: string;
  /** Pushes `wt.branch` to `remoteBranch`. Default: `gitPush` with `token`. */
  push?: (wt: RunWorktree, remoteBranch: string) => void;
  /** Default: the GitHub API with `token`. */
  openPullRequest?: OpenPullRequest;
  /** Checks the pull request text and the commits with the gate CI runs. Default: `.factory/gate/cli.ts`. */
  checkRules?: (input: { wt: RunWorktree; title: string; body: string; branch: string }) => RulesReport;
  /** Reviews the real diff before anything is pushed and returns the note for the pull request (null: nothing to say). Its failure is noted, never fatal. */
  review?: (input: { title: string; body: string }) => Promise<string | null>;
  /** Push and pull request token. Read from the environment by the caller, never passed to a builder. */
  token?: string;
}

export type PublishResult =
  | { ok: true; branch: string; number: number; url: string; title: string; rules: string }
  | { ok: false; stage: 'refused' | 'rules' | 'push' | 'pull-request'; reason: string };

const lines = (diff: string): { added: number; removed: number } => {
  let added = 0, removed = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) added++;
    else if (l.startsWith('-') && !l.startsWith('---')) removed++;
  }
  return { added, removed };
};

/** The pull request text. Every number in it comes from the run, not from the builder's own words. */
export function renderPullRequestBody(o: { summary: string; result: ChangeResult; review?: string }): string {
  const { result } = o;
  const { added, removed } = lines(result.diff);
  const phases = result.phases.map(p => {
    const out = p.outcome;
    const checks = out.checks.length ? out.checks.map(c => `${c.name} ${c.ok ? 'pass' : 'fail'}`).join(', ') : 'no checks ran';
    return `- ${p.name}: ${out.status === 'passed' ? `passed on attempt ${out.iterations}` : 'did not pass'} (${checks})${out.status === 'passed' && out.commit ? `, commit ${out.commit.slice(0, 7)}` : ''}`;
  });
  const manual = [...new Set(result.manualChecks)];
  return [
    '## What',
    o.summary.trim(),
    '',
    `The change touches ${result.files.length} file${result.files.length === 1 ? '' : 's'} (+${added} -${removed}): ${result.files.slice(0, 15).join(', ')}${result.files.length > 15 ? ', ...' : ''}.`,
    '',
    '## Testing',
    'Built phase by phase in a worktree; after each phase the project\'s checks and the phase\'s own checks ran, and the phase was committed only when they passed.',
    ...phases,
    '',
    ...(manual.length ? ['## For a person to check', ...manual.map(m => `- ${m}`), ''] : []),
    ...(o.review ? ['## Review', o.review.trim(), ''] : []),
    '## Rollback',
    'Revert the merge commit. The change is on its own branch and nothing else depends on it.'
  ].join('\n');
}

const GATE_CLI = path.join(__dirname, '..', 'gate', 'cli.ts');

/** The gate CI runs (`.factory/gate/cli.ts`), on the worktree's head against its base, with the body in a temporary file. */
export function gateRules(input: { wt: RunWorktree; title: string; body: string; branch: string }): RulesReport {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-body-'));
  try {
    const file = path.join(dir, 'body.md');
    fs.writeFileSync(file, input.body);
    const r = spawnSync('npx', ['ts-node', GATE_CLI, '--base', input.wt.baseRef, '--head', 'HEAD', '--branch', input.branch, '--title', input.title, '--body-file', file], { cwd: input.wt.dir, encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024 });
    return { ok: r.status === 0, output: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Pushes the run's branch to `remoteBranch`, once, never forced, hooks off. The token goes in through the environment, not the command line. */
export function gitPush(wt: RunWorktree, remoteBranch: string, o: { token?: string; remote?: string } = {}): void {
  if (!BRANCH.test(remoteBranch)) throw new Error(`"${remoteBranch}" is not a branch name this factory pushes (feature/, fix/, enhancement/ or chore/ and lower-case words)`);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (o.token) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${o.token}`).toString('base64')}`;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'push', o.remote ?? 'origin', `refs/heads/${wt.branch}:refs/heads/${remoteBranch}`], { cwd: wt.dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function githubPullRequests(token: string): OpenPullRequest {
  const api = new GitHubAPI(token);
  return async r => {
    const number = await api.createPR({ owner: r.owner, repo: r.repo, title: r.title, body: r.body, branch: r.head, base: r.base, draft: r.draft });
    return { number, url: `https://github.com/${r.owner}/${r.repo}/pull/${number}` };
  };
}

const failure = (e: unknown, token?: string): string => {
  let text = String((e as { stderr?: Buffer | string }).stderr || (e as Error).message).trim().split('\n').slice(-3).join(' ');
  if (token) for (const secret of [token, Buffer.from(`x-access-token:${token}`).toString('base64')]) text = text.split(secret).join('[hidden]');
  return text;
};

export async function publishChange(o: PublishOptions): Promise<PublishResult> {
  const { result } = o;
  if (result.status !== 'complete') return { ok: false, stage: 'refused', reason: `the run stopped${result.stopped ? ` in "${result.stopped.phase}": ${result.stopped.reason}` : ''}; a stopped run is shown to a person, not published` };
  if (result.files.length === 0) return { ok: false, stage: 'refused', reason: 'the run changed no files' };
  const branch = o.remoteBranch ?? `feature/${branchSlug(o.title)}`;
  if (!BRANCH.test(branch)) return { ok: false, stage: 'refused', reason: `"${branch}" is not a branch name this factory pushes (feature/, fix/, enhancement/ or chore/ and lower-case words)` };

  let body = renderPullRequestBody({ summary: o.summary, result });
  if (o.review) {
    let note: string | null;
    try { note = await o.review({ title: o.title, body }); } catch (e) { note = `The review before publishing could not run: ${failure(e)}. CI's review decides.`; }
    if (note) body = renderPullRequestBody({ summary: o.summary, result, review: note });
  }
  const rules = (o.checkRules ?? gateRules)({ wt: o.wt, title: o.title, body, branch });
  if (!rules.ok) return { ok: false, stage: 'rules', reason: `the pull request breaks the rules CI checks; nothing was pushed:\n${rules.output}` };

  try { (o.push ?? ((wt, b) => gitPush(wt, b, { token: o.token })))(o.wt, branch); }
  catch (e) { return { ok: false, stage: 'push', reason: failure(e, o.token) }; }

  const open = o.openPullRequest ?? (o.token ? githubPullRequests(o.token) : undefined);
  if (!open) return { ok: false, stage: 'pull-request', reason: `the branch ${branch} was pushed but there is no token to open the pull request; open it by hand` };
  try {
    const pr = await open({ ...o.repo, title: o.title, body, head: branch, base: o.base ?? 'main', draft: true });
    return { ok: true, branch, number: pr.number, url: pr.url, title: o.title, rules: rules.output };
  } catch (e) { return { ok: false, stage: 'pull-request', reason: `the branch ${branch} was pushed but the pull request was not opened: ${failure(e, o.token)}` }; }
}

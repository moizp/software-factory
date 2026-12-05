import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { branchSlug, gateRules, gitPush, publishChange, renderPullRequestBody, PullRequestRequest } from '../change/publish';
import { ChangeResult, runChange } from '../change/run';
import { createWorktree } from '../change/worktree';
import { PlanPhase, stubPlan } from '../plan';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'change-publish-'));
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const ME = { name: 'moizp', email: 'amoizp@yahoo.com' };

/** A repository with an origin that is a local bare repository, and a finished change in a worktree. */
async function finished(opts: { phases?: PlanPhase[]; fail?: boolean } = {}) {
  const bare = tmp(); git(bare, 'init', '-q', '--bare', '-b', 'main');
  const d = tmp();
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'config', 'user.name', 'someone-else'); git(d, 'config', 'user.email', 'else@example.com');
  fs.mkdirSync(path.join(d, 'src')); fs.writeFileSync(path.join(d, 'src', 'a.ts'), 'export const a = 1;\n');
  git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', 'chore: start');
  git(d, 'remote', 'add', 'origin', bare); git(d, 'push', '-q', 'origin', 'main'); git(d, 'fetch', '-q', 'origin');
  const wt = createWorktree({ repoDir: d, runId: 'run-1', root: path.join(tmp(), 'wts') });
  const phases = opts.phases ?? [{ name: 'Add b', goal: 'b exists', serves: [], files: ['src/b.ts'], automated_checks: ['npm test'], manual_checks: ['look at b in the app'] }];
  const result = await runChange({
    wt, plan: { ...stubPlan(), phases }, approved: true, identity: ME, protectedPaths: [], maxIterations: 1,
    build: async () => { fs.writeFileSync(path.join(wt.dir, 'src', 'b.ts'), 'export const b = 2;\n'); return {}; },
    gates: () => ({ ok: !opts.fail, results: [{ name: 'test', command: 'npm test', ok: !opts.fail, status: 'ran', code: opts.fail ? 1 : 0, ms: 5, tail: 'bad' }] })
  });
  return { wt, bare, d, result };
}
const base = { title: 'feat: add b to the app', summary: 'Adds b so that the app can show it.', repo: { owner: 'o', repo: 'r' } };
const okRules = () => ({ ok: true, output: 'No issues.' });
const fakePr = () => { const calls: PullRequestRequest[] = []; return { calls, open: async (r: PullRequestRequest) => { calls.push(r); return { number: 7, url: 'https://github.com/o/r/pull/7' }; } }; };

describe('the pull request text', () => {
  it('states what ran from the run itself, and the manual checks', async () => {
    const { result } = await finished();
    const body = renderPullRequestBody({ summary: 'Adds b.', result });
    expect(body).toContain('## What\nAdds b.');
    expect(body).toContain('1 file (+1 -0): src/b.ts');
    expect(body).toContain('- Add b: passed on attempt 1 (test pass), commit ');
    expect(body).toContain('## For a person to check\n- look at b in the app');
    expect(body).toContain('## Rollback');
    expect(body).not.toMatch(/Generated|Co-Authored/);
  });
  it('says so when no checks ran for a phase', () => {
    const result = { status: 'complete', files: ['a'], diff: '', manualChecks: [], tokens: 0, phases: [{ name: 'P', manualChecks: [], outcome: { status: 'passed', iterations: 2, commit: null, files: [], tokens: 0, checks: [] } }] } as unknown as ChangeResult;
    const body = renderPullRequestBody({ summary: 's', result });
    expect(body).toContain('passed on attempt 2 (no checks ran)');
    expect(body).not.toContain('For a person');
  });
  it('makes branch names from titles', () => {
    expect(branchSlug('feat: Add the invoice total!')).toBe('add-the-invoice-total');
    expect(branchSlug('fix(core): x')).toBe('x');
    expect(branchSlug('!!!')).toBe('change');
  });
});

describe('publishing a change', () => {
  it('pushes the branch once and opens a draft pull request with the real text', async () => {
    const { wt, bare, result } = await finished();
    const pr = fakePr();
    const r = await publishChange({ ...base, wt, result, checkRules: okRules, openPullRequest: pr.open });
    expect(r).toMatchObject({ ok: true, branch: 'feature/add-b-to-the-app', number: 7, url: 'https://github.com/o/r/pull/7' });
    expect(git(bare, 'log', '--format=%an|%s', 'main..feature/add-b-to-the-app')).toBe('moizp|feat: add b');
    expect(pr.calls).toHaveLength(1);
    expect(pr.calls[0]).toMatchObject({ owner: 'o', repo: 'r', head: 'feature/add-b-to-the-app', base: 'main', draft: true, title: 'feat: add b to the app' });
    expect(pr.calls[0].body).toContain('look at b in the app');
  });
  it('refuses a stopped run, an empty run and a bad branch name, and pushes nothing', async () => {
    const { wt, bare, result } = await finished();
    const push = jest.fn();
    const stopped = { ...result, status: 'stopped', stopped: { phase: 'Two', reason: 'still failing' } } as ChangeResult;
    expect(await publishChange({ ...base, wt, result: stopped, push, checkRules: okRules })).toMatchObject({ ok: false, stage: 'refused', reason: expect.stringContaining('"Two": still failing') });
    expect(await publishChange({ ...base, wt, result: { ...result, files: [] }, push, checkRules: okRules })).toMatchObject({ ok: false, stage: 'refused', reason: 'the run changed no files' });
    expect(await publishChange({ ...base, wt, result, push, checkRules: okRules, remoteBranch: 'main' })).toMatchObject({ ok: false, stage: 'refused' });
    expect(push).not.toHaveBeenCalled();
    expect(git(bare, 'branch', '--list')).not.toContain('feature');
  });
  it('does not push when the rules CI checks fail', async () => {
    const { wt, bare, result } = await finished();
    const pr = fakePr(); const push = jest.fn();
    const r = await publishChange({ ...base, wt, result, push, openPullRequest: pr.open, checkRules: () => ({ ok: false, output: '- error: body: attribution' }) });
    expect(r).toMatchObject({ ok: false, stage: 'rules', reason: expect.stringContaining('nothing was pushed') });
    expect(push).not.toHaveBeenCalled();
    expect(pr.calls).toHaveLength(0);
    expect(git(bare, 'branch', '--list')).not.toContain('feature');
  });
  it('reports a failed push without opening a pull request', async () => {
    const { wt, d, result } = await finished();
    git(d, 'remote', 'set-url', 'origin', path.join(tmp(), 'missing.git'));
    const pr = fakePr();
    const r = await publishChange({ ...base, wt, result, checkRules: okRules, openPullRequest: pr.open });
    expect(r).toMatchObject({ ok: false, stage: 'push' });
    expect(pr.calls).toHaveLength(0);
  });
  it('says the branch is pushed when there is no token to open the pull request, and when opening fails', async () => {
    const { wt, result } = await finished();
    const r = await publishChange({ ...base, wt, result, checkRules: okRules });
    expect(r).toMatchObject({ ok: false, stage: 'pull-request', reason: expect.stringContaining('was pushed but there is no token') });
    const second = await finished();
    const r2 = await publishChange({ ...base, wt: second.wt, result: second.result, checkRules: okRules, token: 'sekrit-token', openPullRequest: async () => { throw new Error('403 sekrit-token denied'); } });
    expect(r2).toMatchObject({ ok: false, stage: 'pull-request' });
    expect((r2 as { reason: string }).reason).not.toContain('sekrit-token');
    expect((r2 as { reason: string }).reason).toContain('was pushed but the pull request was not opened');
  });
});

describe('the push', () => {
  it('refuses branch names outside the naming rules', async () => {
    const { wt } = await finished();
    for (const b of ['main', 'develop', 'feature/Has Space', 'feature/x', 'release/v1.0.0', '../main']) expect(() => gitPush(wt, b)).toThrow(/not a branch name/);
  });
  it('is never forced: a branch that moved on the remote is refused', async () => {
    const { wt, d, bare, result } = await finished();
    expect((await publishChange({ ...base, wt, result, checkRules: okRules, openPullRequest: fakePr().open })).ok).toBe(true);
    git(wt.dir, '-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit', '-q', '--allow-empty', '-m', 'chore: local only');
    const other = tmp(); git(other, 'clone', '-q', bare, '.'); git(other, 'checkout', '-q', 'feature/add-b-to-the-app');
    git(other, '-c', 'user.name=y', '-c', 'user.email=y@example.com', 'commit', '-q', '--allow-empty', '-m', 'chore: remote only');
    git(other, 'push', '-q', 'origin', 'feature/add-b-to-the-app');
    expect(() => gitPush(wt, 'feature/add-b-to-the-app')).toThrow();
    expect(git(bare, 'log', '-1', '--format=%s', 'feature/add-b-to-the-app')).toBe('chore: remote only');
    void d;
  });
  it('does not show the token in a failure', async () => {
    const { wt, d, result } = await finished();
    git(d, 'remote', 'set-url', 'origin', 'https://127.0.0.1:1/o/r.git');
    const r = await publishChange({ ...base, wt, result, checkRules: okRules, token: 'sekrit123' });
    expect(r).toMatchObject({ ok: false, stage: 'push' });
    expect(JSON.stringify(r)).not.toContain('sekrit123');
    expect(JSON.stringify(r)).not.toContain(Buffer.from('x-access-token:sekrit123').toString('base64'));
  });
});

describe('the rules check CI runs', () => {
  it('passes a plain pull request and fails one with attribution', async () => {
    const { wt, result } = await finished();
    const body = renderPullRequestBody({ summary: 'Adds b so that the app can show it.', result });
    const good = gateRules({ wt, title: 'feat: add b to the app', body, branch: 'feature/add-b' });
    expect(good.output).toContain('No issues');
    expect(good.ok).toBe(true);
    const bad = gateRules({ wt, title: 'feat: add b to the app', body: `${body}\n\nCo-Authored-By: Claude <noreply@anthropic.com>`, branch: 'feature/add-b' });
    expect(bad.ok).toBe(false);
    expect(bad.output).toContain('attribution');
  }, 120000);
});

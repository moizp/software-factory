import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { approveChange, buildChange, newRunId, planChange, runPaths } from '../change/command';
import { PullRequestRequest } from '../change/publish';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'change-command-'));
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const ME = { name: 'moizp', email: 'amoizp@yahoo.com' };

/** A project with a protected-path policy, an origin (a local bare repository) and a file to change. */
function project() {
  const bare = tmp(); git(bare, 'init', '-q', '--bare', '-b', 'main');
  const d = tmp();
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'config', 'user.name', 'someone-else'); git(d, 'config', 'user.email', 'else@example.com');
  fs.mkdirSync(path.join(d, 'src')); fs.mkdirSync(path.join(d, '.factory'));
  fs.writeFileSync(path.join(d, 'src', 'total.ts'), 'export const total = (n: number) => n;\n');
  fs.writeFileSync(path.join(d, '.factory', 'policy.json'), JSON.stringify({ version: 1, default: { auto_merge: false, approvals: 1, require: ['ci'] }, protected_paths: ['.github/**', '.factory/**'], rules: [] }));
  git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', 'chore: start');
  git(d, 'remote', 'add', 'origin', bare); git(d, 'push', '-q', 'origin', 'main'); git(d, 'fetch', '-q', 'origin');
  return { d, bare };
}
const research = { summary: 'The total lives in src/total.ts.', references: [{ file: 'src/total.ts', line: 1, note: 'the total' }] };
const plan = { phases: [{ name: 'Add tax to the total', goal: 'The total includes 20 percent tax', files: ['src/total.ts', 'src/total.test.ts'], automated_checks: ['npm test'], manual_checks: ['Check the total in the app'] }] };
const ask = (answers: unknown[] = [research, plan]) => { const log: string[] = []; return { log, ask: async (p: string) => { log.push(p); return { text: JSON.stringify(answers[log.length - 1]) }; } }; };
const green = () => ({ ok: true, results: [{ name: 'test', command: 'npm test', ok: true, status: 'ran' as const, code: 0, ms: 1, tail: '' }] });
const builder = (dirOf: () => string) => async () => {
  fs.writeFileSync(path.join(dirOf(), 'src', 'total.ts'), 'export const total = (n: number) => n * 1.2;\n');
  fs.writeFileSync(path.join(dirOf(), 'src', 'total.test.ts'), "import { total } from './total';\nit('adds tax', () => expect(total(10)).toBe(12));\n");
  return { usage: { totalTokens: 50 } as never };
};
const fakePr = () => { const calls: PullRequestRequest[] = []; return { calls, open: async (r: PullRequestRequest) => { calls.push(r); return { number: 9, url: 'https://github.com/o/r/pull/9' }; } }; };
const repo = { owner: 'o', repo: 'r' };
const treeOf = (storeDir: string): string => JSON.parse(fs.readFileSync(path.join(storeDir, 'worktree.json'), 'utf-8')).dir;

describe('plan', () => {
  it('researches and plans in a worktree and keeps what it learned', async () => {
    const { d } = project();
    const a = ask();
    const r = await planChange({ repoDir: d, issue: 'Add 20 percent tax to the total', ask: a.ask, id: 'change-1' });
    expect(r.id).toBe('change-1');
    expect(r.plan.phases[0].name).toBe('Add tax to the total');
    expect(r.summary).toContain('src/total.ts:1 the total');
    expect(r.summary).toContain('Add tax to the total');
    expect(a.log).toHaveLength(2);
    for (const f of ['issue.txt', 'research.json', 'plan.json', 'worktree.json']) expect(fs.existsSync(path.join(r.paths.storeDir, f))).toBe(true);
    expect(git(d, 'branch', '--list', 'factory/change-1')).toContain('factory/change-1');
    expect(fs.existsSync(path.join(r.paths.storeDir, 'approval.json'))).toBe(false);
  });
  it('removes its worktree and branch when research or planning fails', async () => {
    const { d } = project();
    await expect(planChange({ repoDir: d, issue: 'x', id: 'change-2', ask: async () => ({ text: 'nothing useful' }) })).rejects.toThrow(/research could not be used/);
    expect(git(d, 'branch', '--list', 'factory/*')).toBe('');
    expect(fs.existsSync(path.join(runPaths(d, 'change-2').worktreeRoot, 'change-2'))).toBe(false);
    expect(fs.existsSync(runPaths(d, 'change-2').storeDir)).toBe(false);
  });
  it('refuses a plan that lists a protected path', async () => {
    const { d } = project();
    const bad = { phases: [{ ...plan.phases[0], files: ['.factory/policy.json', 'src/total.test.ts'] }] };
    await expect(planChange({ repoDir: d, issue: 'x', id: 'change-3', ask: ask([research, bad, bad]).ask })).rejects.toThrow(/protected path/);
    expect(git(d, 'branch', '--list', 'factory/*')).toBe('');
  });
  it('is not approved when the plan file was edited into something that cannot be built', async () => {
    const { d } = project();
    const r = await planChange({ repoDir: d, issue: 'x', ask: ask().ask, id: 'change-4' });
    const planFile = path.join(r.paths.storeDir, 'plan.json');
    fs.writeFileSync(planFile, fs.readFileSync(planFile, 'utf-8').replace('src/total.ts', '.factory/policy.json'));
    expect(() => approveChange({ repoDir: d, storeDir: r.paths.storeDir })).toThrow(/cannot be built.*protected path/);
    expect(fs.existsSync(path.join(r.paths.storeDir, 'approval.json'))).toBe(false);
    expect(() => approveChange({ repoDir: d, storeDir: path.join(d, 'workflows', 'nothing') })).toThrow(/no plan/);
  });
  it('needs a request, and makes ids from the clock', async () => {
    const { d } = project();
    await expect(planChange({ repoDir: d, issue: '  ', ask: ask().ask })).rejects.toThrow(/say what to change/);
    expect(newRunId(new Date('2026-12-05T09:08:07.123Z'))).toBe('change-20261205-090807');
  });
});

describe('approve and build', () => {
  async function planned() {
    const { d, bare } = project();
    const r = await planChange({ repoDir: d, issue: 'Add 20 percent tax to the total', ask: ask().ask, id: 'change-1' });
    const base = (over: object = {}) => {
      const pr = fakePr();
      return { pr, opts: { repoDir: d, storeDir: r.paths.storeDir, identity: ME, build: builder(() => treeOf(r.paths.storeDir)), gates: green, install: () => ({ ok: true as const, skipped: 'test' }), repo, publish: { openPullRequest: pr.open, checkRules: () => ({ ok: true, output: 'No issues.' }) }, ...over } };
    };
    return { d, bare, r, base };
  }

  it('builds the approved plan and opens a draft pull request, start to finish', async () => {
    const { d, bare, r, base } = await planned();
    const a = approveChange({ repoDir: d, storeDir: r.paths.storeDir, now: new Date('2026-12-05T10:00:00Z') });
    expect(a.planSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(a.summary).toContain('Add tax to the total');
    const { pr, opts } = base();
    const out = await buildChange(opts);
    expect(out.status).toBe('published');
    expect(pr.calls).toHaveLength(1);
    expect(pr.calls[0]).toMatchObject({ draft: true, base: 'main', head: 'feature/add-tax-to-the-total' });
    expect(pr.calls[0].body).toContain('Check the total in the app');
    expect(git(bare, 'log', '--format=%an|%s', 'main..feature/add-tax-to-the-total')).toBe('moizp|feat: add tax to the total');
    expect(git(bare, 'show', 'feature/add-tax-to-the-total:src/total.ts')).toContain('1.2');
    for (const f of ['approval.json', 'result.json', 'publish.json']) expect(fs.existsSync(path.join(r.paths.storeDir, f))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(r.paths.storeDir, 'result.json'), 'utf-8')).status).toBe('complete');
  });
  it('reviews the real diff before publishing, keeps the full review and puts the note in the pull request', async () => {
    const { d, r, base } = await planned();
    approveChange({ repoDir: d, storeDir: r.paths.storeDir });
    const { pr, opts } = base({ review: async ({ result }: { result: { diff: string } }) => ({ note: `Reviewed ${result.diff.length > 0 ? 'the real diff' : 'nothing'}: verdict approve.`, full: { verdict: 'approve' } }) });
    expect((await buildChange(opts)).status).toBe('published');
    expect(pr.calls[0].body).toContain('## Review\nReviewed the real diff: verdict approve.');
    expect(JSON.parse(fs.readFileSync(path.join(r.paths.storeDir, 'review.json'), 'utf-8'))).toEqual({ verdict: 'approve' });
  });
  it('passes the rules CI checks with the text it writes', async () => {
    const { d, bare, r, base } = await planned();
    approveChange({ repoDir: d, storeDir: r.paths.storeDir });
    const { opts } = base({ publish: { openPullRequest: fakePr().open } });
    const out = await buildChange(opts);
    expect(out.status).toBe('published');
    expect(git(bare, 'branch', '--list', 'feature/*')).toContain('add-tax-to-the-total');
  }, 120000);
  it('refuses to build before approval, after the plan was edited, twice, or in a dirty worktree', async () => {
    const { d, r, base } = await planned();
    expect(await buildChange(base().opts)).toEqual({ status: 'refused', reason: expect.stringContaining('not been approved') });
    approveChange({ repoDir: d, storeDir: r.paths.storeDir });
    const planFile = path.join(r.paths.storeDir, 'plan.json');
    const original = fs.readFileSync(planFile, 'utf-8');
    fs.writeFileSync(planFile, original.replace('Add tax to the total', 'Something else'));
    expect(await buildChange(base().opts)).toEqual({ status: 'refused', reason: expect.stringContaining('changed after it was approved') });
    fs.writeFileSync(planFile, original);
    fs.writeFileSync(path.join(treeOf(r.paths.storeDir), 'src', 'stray.ts'), 'x');
    expect(await buildChange(base().opts)).toEqual({ status: 'refused', reason: expect.stringContaining('uncommitted changes') });
    fs.rmSync(path.join(treeOf(r.paths.storeDir), 'src', 'stray.ts'));
    expect((await buildChange(base().opts)).status).toBe('published');
    expect(await buildChange(base().opts)).toEqual({ status: 'refused', reason: expect.stringContaining('already built') });
  });
  it('refuses when the dependencies cannot be installed, before any model call', async () => {
    const { d, r, base } = await planned();
    approveChange({ repoDir: d, storeDir: r.paths.storeDir });
    const build = jest.fn();
    const out = await buildChange(base({ install: () => ({ ok: false as const, tail: 'registry down' }), build }).opts);
    expect(out).toEqual({ status: 'refused', reason: expect.stringContaining('registry down') });
    expect(build).not.toHaveBeenCalled();
  });
  it('stops without pushing when a phase cannot pass', async () => {
    const { d, bare, r, base } = await planned();
    approveChange({ repoDir: d, storeDir: r.paths.storeDir });
    const { pr, opts } = base({ maxIterations: 3, gates: () => ({ ok: false, results: [{ name: 'test', command: 'npm test', ok: false, status: 'ran' as const, code: 1, ms: 1, tail: 'expected 12' }] }) });
    const out = await buildChange(opts);
    expect(out.status).toBe('stopped');
    expect(pr.calls).toHaveLength(0);
    expect(git(bare, 'branch', '--list', 'feature/*')).toBe('');
  });
  it('reports a branch that was pushed when the pull request could not be opened', async () => {
    const { d, r, base } = await planned();
    approveChange({ repoDir: d, storeDir: r.paths.storeDir });
    const { opts } = base({ publish: { openPullRequest: async () => { throw new Error('403'); }, checkRules: () => ({ ok: true, output: '' }) } });
    const out = await buildChange(opts);
    expect(out).toMatchObject({ status: 'not-published', problem: { stage: 'pull-request' } });
  });
});

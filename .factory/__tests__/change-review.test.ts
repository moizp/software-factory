import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { modelCodeGate } from '../change/checks';
import { publishChange } from '../change/publish';
import { renderReviewNote, reviewChange } from '../change/review';
import { phaseGates, runChange } from '../change/run';
import { createWorktree } from '../change/worktree';
import { PlanPhase, stubPlan } from '../plan';
import { STRICT_POLICY } from '../policy-engine';
import { Runner, RunnerRequest } from '../review/types';
import * as modelRun from '../model-code-run';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'change-review-'));
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const ME = { name: 'moizp', email: 'amoizp@yahoo.com' };
const PROMPTS = path.join(__dirname, '..', '..', 'templates', 'ai-review', 'prompts');

async function finished() {
  const bare = tmp(); git(bare, 'init', '-q', '--bare', '-b', 'main');
  const d = tmp();
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'config', 'user.name', 'x'); git(d, 'config', 'user.email', 'x@example.com');
  fs.mkdirSync(path.join(d, 'src')); fs.writeFileSync(path.join(d, 'src', 'a.ts'), 'export const a = 1;\n');
  git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', 'chore: start');
  git(d, 'remote', 'add', 'origin', bare); git(d, 'push', '-q', 'origin', 'main'); git(d, 'fetch', '-q', 'origin');
  const wt = createWorktree({ repoDir: d, runId: 'run-1', root: path.join(tmp(), 'wts') });
  const phase: PlanPhase = { name: 'Add b', goal: 'b', serves: [], files: ['src/b.ts'], automated_checks: ['npm test'], manual_checks: [] };
  const result = await runChange({
    wt, plan: { ...stubPlan(), phases: [phase] }, approved: true, identity: ME, protectedPaths: [], maxIterations: 1,
    build: async () => { fs.writeFileSync(path.join(wt.dir, 'src', 'b.ts'), 'export const b = eval("2");\n'); return {}; },
    gates: () => ({ ok: true, results: [{ name: 'test', command: 'npm test', ok: true, status: 'ran', code: 0, ms: 1, tail: '' }] })
  });
  return { wt, bare, result };
}
const lens = (findings: unknown[], verdict = 'request_changes') => JSON.stringify({ verdict, risk_assessment: 'r', claims_check: [], findings, needs_context: [] });
const runnerOf = (text: string): Runner & { calls: RunnerRequest[] } => { const calls: RunnerRequest[] = []; return { kind: 'cli', calls, run: async req => { calls.push(req); return { text, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: 0 } }; } }; };
const finding = { severity: 'major', category: 'security', file: 'src/b.ts', line: 1, evidence_quote: 'export const b = eval("2");', explanation: 'SECRET PROSE eval of a string', suggested_fix: 'do not', confidence: 'high' };
const policy = { ...STRICT_POLICY, protected_paths: [] };

describe('the review of the real diff', () => {
  it('sends the real diff to the review and keeps only findings grounded in it', async () => {
    const { wt, result } = await finished();
    const runner = runnerOf(lens([finding, { ...finding, evidence_quote: 'not in the diff at all', category: 'logic' }]));
    const r = await reviewChange({ wt, result, title: 'feat: add b', body: 'body', policy, promptsDir: PROMPTS, runner });
    expect(runner.calls.length).toBeGreaterThan(0);
    expect(runner.calls[0].prompt).toContain('+export const b = eval("2");');
    expect(r.findings.map(f => f.category)).toContain('security');
    expect(r.findings.some(f => f.category === 'logic')).toBe(false);
    expect(r.dropped_ungrounded).toBeGreaterThan(0);
    expect(r.verdict).toBe('request_changes');
    expect(r.head_sha).toBe(git(wt.dir, 'rev-parse', 'HEAD'));
  });
  it('says so when there is no credential, and fails closed rather than approving', async () => {
    const { wt, result } = await finished();
    const r = await reviewChange({ wt, result, title: 'feat: add b', body: 'body', policy, promptsDir: PROMPTS, runner: null });
    expect(r.status).toBe('failed_closed');
    expect(renderReviewNote(r)).toMatch(/could not be completed: no Claude credential available\. CI's review decides/);
  });
  it('puts only verdict, status and finding headers in the note, never the model\'s prose', async () => {
    const { wt, result } = await finished();
    const r = await reviewChange({ wt, result, title: 'feat: add b', body: 'body', policy, promptsDir: PROMPTS, runner: runnerOf(lens([finding])) });
    const note = renderReviewNote(r);
    expect(note).toContain('verdict request_changes');
    expect(note).toContain('- major: security (src/b.ts:1, high confidence)');
    expect(note).not.toContain('SECRET PROSE');
    expect(note).toContain('CI runs the review of record');
  });
});

describe('the review in the pull request', () => {
  const base = { title: 'feat: add b to the app', summary: 'Adds b so the app can show it.', repo: { owner: 'o', repo: 'r' } };
  const rules = () => ({ ok: true, output: 'No issues.' });
  const open = (bodies: string[]) => async (r: { body: string }) => { bodies.push(r.body); return { number: 3, url: 'u' }; };

  it('adds a Review section before the rules check and the push', async () => {
    const { wt, result } = await finished();
    const bodies: string[] = [];
    const seen: string[] = [];
    const out = await publishChange({ ...base, wt, result, openPullRequest: open(bodies), checkRules: i => { seen.push(i.body); return rules(); }, review: async () => 'Reviewed before publishing: verdict approve.' });
    expect(out.ok).toBe(true);
    expect(bodies[0]).toContain('## Review\nReviewed before publishing: verdict approve.');
    expect(seen[0]).toContain('## Review');
  });
  it('publishes without a Review section when there is nothing to say, and notes a review that could not run', async () => {
    const { wt, result } = await finished();
    const bodies: string[] = [];
    expect((await publishChange({ ...base, wt, result, openPullRequest: open(bodies), checkRules: rules, review: async () => null })).ok).toBe(true);
    expect(bodies[0]).not.toContain('## Review');
    const second = await finished();
    const more: string[] = [];
    const out = await publishChange({ ...base, wt: second.wt, result: second.result, openPullRequest: open(more), checkRules: rules, review: async () => { throw new Error('runner down'); } });
    expect(out.ok).toBe(true);
    expect(more[0]).toContain('The review before publishing could not run: runner down');
  });
});

describe('checks that run in this process', () => {
  const ran = (over: Partial<ReturnType<typeof modelRun.runModelCodeCheck>>) => jest.spyOn(modelRun, 'runModelCodeCheck').mockReturnValue(over as never);
  afterEach(() => jest.restoreAllMocks());

  it('model:code-check is not a check for a project without a model', () => {
    expect(modelCodeGate(tmp())).toBeNull();
  });
  it('turns the model code check into a gate result', () => {
    ran({ status: 'done', findings: [], files: 2, message: 'Model and code agree (2 files).', failed: false });
    expect(modelCodeGate('/x')).toMatchObject({ name: 'model:code-check', ok: true, code: 0, status: 'ran', tail: 'Model and code agree (2 files).' });
    ran({ status: 'done', findings: [], files: 2, message: '- error: src/lib/core/invoice.ts:2 Invoice has the state "lost"', failed: true });
    expect(modelCodeGate('/x')).toMatchObject({ ok: false, code: 1, tail: expect.stringContaining('state "lost"') });
    ran({ status: 'invalid', message: 'The domain model cannot be used' });
    expect(modelCodeGate('/x')).toMatchObject({ ok: false, code: 2 });
    ran({ status: 'skipped', message: 'nothing' });
    expect(modelCodeGate('/x')).toBeNull();
  });
  it('a phase fails when an in-process check fails, and the failure is in its report', async () => {
    const { wt } = await finished();
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.tmpdir() };
    fs.writeFileSync(path.join(wt.dir, 'package.json'), JSON.stringify({ name: 'f', version: '1.0.0', scripts: { ok: 'node -e "process.exit(0)"' } }));
    const phase: PlanPhase = { name: 'P', serves: [], files: ['src/a.ts'], automated_checks: ['npm run ok'], manual_checks: [] };
    const bad = { name: 'model:code-check', command: 'model:code-check', ok: false, status: 'ran' as const, code: 1, ms: 1, tail: 'Invoice has the state "lost"' };
    expect(phaseGates({ worktree: wt.dir, env }, [() => null])(phase).ok).toBe(true);
    const failing = phaseGates({ worktree: wt.dir, env }, [() => bad])(phase);
    expect(failing.ok).toBe(false);
    expect(failing.results.map(r => r.name)).toEqual(['npm run ok', 'model:code-check']);
  });
});

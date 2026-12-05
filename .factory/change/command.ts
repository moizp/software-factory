import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { loadPolicy } from '../policy-engine';
import { ImplementationPlan, renderPlanSummary } from '../plan';
import { InstallResult, BuilderReply } from './builder';
import { parseChangePlan, runPlanner } from './planner';
import { PublishOptions, PublishResult, publishChange } from './publish';
import { Research, renderResearch, runResearch } from './research';
import { ChangeResult, ChangeRunOptions, runChange } from './run';
import { Identity, RunWorktree, createWorktree, removeWorktree } from './worktree';
import { changedPaths } from './builder';

/**
 * F6-5c, change mode, the command's three steps. Each is a function with its dependencies passed in, so the whole path
 * (research, plan, approval, build, publish) runs in tests with a stand-in for the model and a local remote:
 *
 *   plan     a worktree, read-only research, a plan   -> a person reads it
 *   approve  records the hash of the plan that was read -> the build runs only that plan
 *   build    checks the hash, installs dependencies, builds phase by phase, publishes a draft pull request
 *
 * Everything a run learns is kept in `workflows/<id>/` (issue, research, plan, approval, result), and the build is
 * refused if the plan file is not byte for byte the one that was approved.
 */

const sha = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');
const read = (dir: string, name: string): string => fs.readFileSync(path.join(dir, name), 'utf-8');
const write = (dir: string, name: string, text: string): void => fs.writeFileSync(path.join(dir, name), text.endsWith('\n') ? text : `${text}\n`);
const json = (v: unknown): string => JSON.stringify(v, null, 2);

export function newRunId(now: Date = new Date()): string {
  return `change-${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-')}`;
}

export interface Paths { id: string; storeDir: string; worktreeRoot: string }
export function runPaths(repoDir: string, id: string): Paths {
  return { id, storeDir: path.join(repoDir, 'workflows', id), worktreeRoot: path.join(repoDir, 'workflows', 'worktrees') };
}

// ---- plan ------------------------------------------------------------------------------------------------------------

export interface PlanStepOptions {
  repoDir: string;
  id?: string;
  issue: string;
  baseRef?: string;
  /** Asks the confined, read-only model (research and planning) in the run's worktree. */
  ask: (prompt: string, wt: RunWorktree) => Promise<{ text: string }>;
  now?: Date;
}
export interface PlanStepResult { id: string; plan: ImplementationPlan; research: Research; summary: string; paths: Paths }

export async function planChange(o: PlanStepOptions): Promise<PlanStepResult> {
  if (!o.issue.trim()) throw new Error('say what to change');
  const paths = runPaths(o.repoDir, o.id ?? newRunId(o.now));
  if (fs.existsSync(paths.storeDir)) throw new Error(`${paths.storeDir} already exists`);
  const baseRef = o.baseRef ?? 'origin/main';
  const wt = createWorktree({ repoDir: o.repoDir, runId: paths.id, baseRef, root: paths.worktreeRoot });
  try {
    const ask = (prompt: string) => o.ask(prompt, wt);
    const research = await runResearch({ ask, worktree: wt.dir, issue: o.issue });
    const plan = await runPlanner({ ask, issue: o.issue, research, protectedPaths: loadPolicy(baseRef, o.repoDir).protected_paths });
    fs.mkdirSync(paths.storeDir, { recursive: true });
    write(paths.storeDir, 'issue.txt', o.issue);
    write(paths.storeDir, 'research.json', json(research));
    write(paths.storeDir, 'plan.json', json(plan));
    write(paths.storeDir, 'worktree.json', json({ dir: wt.dir, branch: wt.branch, baseRef: wt.baseRef }));
    return { id: paths.id, plan, research, summary: `${renderResearch(research)}\n\nPlan:\n${renderPlanSummary(plan)}`, paths };
  } catch (e) {
    removeWorktree(wt, { deleteBranch: true });
    throw e;
  }
}

// ---- approve ---------------------------------------------------------------------------------------------------------

/** Records the hash of the plan file as it is now. Run it after reading the plan, by the person who approves it. */
export function approveChange(o: { repoDir: string; storeDir: string; now?: Date }): { planSha256: string; summary: string } {
  if (!fs.existsSync(path.join(o.storeDir, 'plan.json'))) throw new Error(`there is no plan in ${o.storeDir}; run plan first`);
  const text = read(o.storeDir, 'plan.json');
  const plan = loadPlan(o.repoDir, o.storeDir, text);
  const planSha256 = sha(text);
  write(o.storeDir, 'approval.json', json({ planSha256, approvedAt: (o.now ?? new Date()).toISOString() }));
  return { planSha256, summary: renderPlanSummary(plan) };
}

/** The plan file, checked again against the rules for a change (a person may have edited it) and the base branch's protected paths. */
function loadPlan(repoDir: string, storeDir: string, text: string): ImplementationPlan {
  const tree = JSON.parse(read(storeDir, 'worktree.json')) as { baseRef: string };
  try { return parseChangePlan(JSON.parse(text), { protectedPaths: loadPolicy(tree.baseRef, repoDir).protected_paths }); }
  catch (e) { throw new Error(`the plan file cannot be built: ${(e as Error).message}`); }
}

// ---- build -----------------------------------------------------------------------------------------------------------

export interface BuildStepOptions {
  repoDir: string;
  storeDir: string;
  identity: Identity | null;
  build: ChangeRunOptions['build'];
  gates: ChangeRunOptions['gates'];
  /** Installs the project's dependencies in the worktree (`installDependencies`, with scripts off). */
  install: (wt: RunWorktree) => InstallResult;
  repo: { owner: string; repo: string };
  token?: string;
  maxTokens?: number;
  maxIterations?: number;
  /** Test seams for publishing; by default the real push and the GitHub API. */
  publish?: Partial<Pick<PublishOptions, 'push' | 'openPullRequest' | 'checkRules'>>;
  /** Reviews the real diff before publishing (`reviewChange`); the full result is kept in `review.json`. Absent: not reviewed, and the pull request says nothing. */
  review?: (input: { wt: RunWorktree; result: ChangeResult; title: string; body: string }) => Promise<{ note: string; full: unknown } | null>;
  onPhase?: ChangeRunOptions['onPhase'];
}
export type BuildStepResult =
  | { status: 'published'; result: ChangeResult; published: Extract<PublishResult, { ok: true }> }
  | { status: 'not-published'; result: ChangeResult; problem: Extract<PublishResult, { ok: false }> }
  | { status: 'stopped'; result: ChangeResult }
  | { status: 'refused'; reason: string };

export async function buildChange(o: BuildStepOptions): Promise<BuildStepResult> {
  if (!fs.existsSync(path.join(o.storeDir, 'approval.json'))) return { status: 'refused', reason: 'the plan has not been approved; run approve after reading it' };
  const planText = read(o.storeDir, 'plan.json');
  const approval = JSON.parse(read(o.storeDir, 'approval.json')) as { planSha256?: string };
  if (approval.planSha256 !== sha(planText)) return { status: 'refused', reason: 'the plan changed after it was approved; read it and approve again' };
  let plan: ImplementationPlan;
  try { plan = loadPlan(o.repoDir, o.storeDir, planText); } catch (e) { return { status: 'refused', reason: (e as Error).message }; }

  const tree = JSON.parse(read(o.storeDir, 'worktree.json')) as { dir: string; branch: string; baseRef: string };
  const wt: RunWorktree = { repoDir: o.repoDir, dir: tree.dir, branch: tree.branch, baseRef: tree.baseRef };
  if (!fs.existsSync(wt.dir)) return { status: 'refused', reason: `the worktree ${wt.dir} is gone; plan again` };
  if (changedPaths(wt.dir).length) return { status: 'refused', reason: `the worktree ${wt.dir} has uncommitted changes; a build starts from a clean one` };
  if (fs.existsSync(path.join(o.storeDir, 'result.json'))) return { status: 'refused', reason: 'this plan was already built; plan again for a new change' };

  const installed = o.install(wt);
  if (!installed.ok) return { status: 'refused', reason: `the dependencies could not be installed:\n${installed.tail}` };

  const issue = fs.existsSync(path.join(o.storeDir, 'issue.txt')) ? read(o.storeDir, 'issue.txt') : undefined;
  const result = await runChange({
    wt, plan, approved: true, issue, build: o.build, gates: o.gates, identity: o.identity,
    maxTokens: o.maxTokens, maxIterations: o.maxIterations, onPhase: o.onPhase
  });
  write(o.storeDir, 'result.json', json({ ...result, diff: undefined, diffBytes: result.diff.length }));
  if (result.status === 'stopped') return { status: 'stopped', result };

  const title = `feat: ${plan.phases.length === 1 ? plan.phases[0].name.toLowerCase() : (issue ?? 'change').split('\n')[0].toLowerCase()}`.replace(/[.!?]+$/, '').slice(0, 72);
  const published = await publishChange({
    wt, result, title, summary: (issue ?? '').split('\n')[0].slice(0, 300) || title, repo: o.repo, token: o.token, ...o.publish,
    ...(o.review ? {
      review: async ({ title: t, body }) => {
        const r = await o.review!({ wt, result, title: t, body });
        if (!r) return null;
        write(o.storeDir, 'review.json', json(r.full));
        return r.note;
      }
    } : {})
  });
  write(o.storeDir, 'publish.json', json(published));
  return published.ok ? { status: 'published', result, published } : { status: 'not-published', result, problem: published };
}

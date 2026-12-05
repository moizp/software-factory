import { ImplementationPlan, PlanPhase } from '../plan';
import { BuilderReply, PhaseOutcome, runPhase } from './builder';
import { InProcessCheck } from './checks';
import { GateReport, runGates, RunOptions } from './gates';
import { Identity, RunWorktree, diffAgainstBase } from './worktree';

/**
 * F6-5a, change mode: an approved plan, built phase by phase in the run's worktree. Each phase is one `runPhase` (builder,
 * boundary, gates, commit), in the plan's order, and the run stops at the first phase that cannot pass: later phases build
 * on earlier ones, so going on would build on something that does not work. The result carries the real diff against the
 * base for the reviewer and the pull request. Nothing here pushes or opens a pull request (F6-5b), and nothing researches
 * (F6-5c): it needs a plan a person has approved and a worktree.
 */

export interface PhaseReport {
  name: string;
  outcome: PhaseOutcome;
  /** Checks the plan leaves to a person for this phase. */
  manualChecks: string[];
}

export interface ChangeResult {
  status: 'complete' | 'stopped';
  phases: PhaseReport[];
  /** Why the run stopped, and in which phase. Absent when complete. */
  stopped?: { phase: string; reason: string };
  tokens: number;
  /** The real change against the base, as the reviewer should see it. */
  diff: string;
  files: string[];
  /** Manual checks of the phases that were built, for the pull request text. */
  manualChecks: string[];
}

export interface ChangeRunOptions {
  wt: RunWorktree;
  plan: ImplementationPlan;
  /** Must be true: a person approved this plan (the plan approval in the pipeline, `planReview`). A run never approves its own plan. */
  approved: boolean;
  /** Request text. Untrusted: quoted to the builder as data. */
  issue?: string;
  build: (prompt: string, ctx: { phase: PlanPhase; iteration: number }) => Promise<BuilderReply>;
  /** Runs the real gates for a phase, in the worktree. `phaseGates` makes this from `runGates`. */
  gates: (phase: PlanPhase) => GateReport;
  identity: Identity | null;
  protectedPaths?: string[];
  maxIterations?: number;
  /** Stop before the next phase once this many tokens are spent. 0 or absent: no limit. */
  maxTokens?: number;
  commitType?: string;
  onPhase?: (event: { phase: string; index: number; of: number; outcome?: PhaseOutcome }) => void;
}

const slug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 50).trim() || 'change';

/** What the plan needs before anything is built, as problems to show a person. */
export function planProblems(plan: ImplementationPlan): string[] {
  const problems: string[] = [];
  if (plan.phases.length === 0) problems.push('the plan has no phases');
  plan.phases.forEach((p, i) => {
    if (p.files.length === 0) problems.push(`phase ${i + 1} "${p.name}" lists no files, so the builder may not change anything`);
    if (p.automated_checks.length === 0) problems.push(`phase ${i + 1} "${p.name}" has no automated check, so nothing could show it is done`);
  });
  return problems;
}

export async function runChange(o: ChangeRunOptions): Promise<ChangeResult> {
  if (o.approved !== true) throw new Error('refusing to build a plan a person has not approved');
  const problems = planProblems(o.plan);
  if (problems.length) throw new Error(`the plan cannot be built: ${problems.join('; ')}`);

  const phases: PhaseReport[] = [];
  let tokens = 0;
  let stopped: ChangeResult['stopped'];
  const of = o.plan.phases.length;

  for (const [index, phase] of o.plan.phases.entries()) {
    if (o.maxTokens && tokens >= o.maxTokens) { stopped = { phase: phase.name, reason: `the token limit of ${o.maxTokens} was reached before this phase` }; break; }
    o.onPhase?.({ phase: phase.name, index, of });
    const outcome = await runPhase({
      wt: o.wt,
      task: [phase.goal ? `${phase.name}: ${phase.goal}` : phase.name, phase.manual_checks.length ? `A person will check by hand: ${phase.manual_checks.join('; ')}` : ''].filter(Boolean).join('\n'),
      issue: o.issue,
      planned: phase.files,
      protectedPaths: o.protectedPaths,
      build: (prompt, iteration) => o.build(prompt, { phase, iteration }),
      gates: () => o.gates(phase),
      identity: o.identity,
      commitMessage: `${o.commitType ?? 'feat'}: ${slug(phase.name)}`,
      maxIterations: o.maxIterations
    });
    tokens += outcome.tokens;
    phases.push({ name: phase.name, outcome, manualChecks: phase.manual_checks });
    o.onPhase?.({ phase: phase.name, index, of, outcome });
    if (outcome.status === 'escalated') { stopped = { phase: phase.name, reason: outcome.reason }; break; }
  }

  const { diff, files } = diffAgainstBase(o.wt);
  return {
    status: stopped ? 'stopped' : 'complete',
    phases,
    ...(stopped ? { stopped } : {}),
    tokens,
    diff,
    files,
    manualChecks: phases.filter(p => p.outcome.status === 'passed').flatMap(p => p.manualChecks)
  };
}

/** Gates for a phase: the project's own checks, the factory checks given, this phase's `automated_checks`, and the checks that run in this process (`modelCodeGate`). */
export function phaseGates(base: Omit<RunOptions, 'extra'>, inProcess: InProcessCheck[] = []): (phase: PlanPhase) => GateReport {
  return phase => {
    const report = runGates({ ...base, extra: phase.automated_checks });
    const more = inProcess.map(check => check(base.worktree)).filter((r): r is NonNullable<typeof r> => r !== null);
    return { ok: report.ok && more.every(r => r.ok), results: [...report.results, ...more] };
  };
}

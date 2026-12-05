import { execFileSync } from 'child_process';
import { Policy } from '../policy-engine';
import { runReview } from '../review/review';
import { ReviewResult, Runner } from '../review/types';
import { ChangeResult } from './run';
import { RunWorktree } from './worktree';

/**
 * F6-6: the review before a pull request is opened reads the real diff, not the builders' descriptions. It is the same
 * review CI runs on the pull request (`.factory/review/`: the lens prompts, grounding of every finding in the diff, a
 * verdict recomputed from the grounded findings), run here so a person sees the findings with the draft. It is advice, not
 * a gate: the pull request is a draft either way, and CI's review is the one of record. No credential means no review, and
 * the pull request says so.
 */

const changedLines = (diff: string): number => diff.split('\n').filter(l => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---'))).length;

export async function reviewChange(o: { wt: RunWorktree; result: ChangeResult; title: string; body: string; policy: Policy; promptsDir: string; runner: Runner | null }): Promise<ReviewResult> {
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: o.wt.dir, encoding: 'utf-8' }).trim();
  return runReview({
    pr: 0, headSha, attempt: 1, title: o.title, body: o.body, diff: o.result.diff, files: o.result.files,
    changedLines: changedLines(o.result.diff), policy: o.policy, promptsDir: o.promptsDir
  }, o.runner);
}

/** The pull request section for a review: only what the run knows (verdict, status, finding headers), never the model's prose. */
export function renderReviewNote(r: ReviewResult): string {
  const head = `Reviewed before publishing: verdict ${r.verdict}, status ${r.status}, risk ${r.tier}${r.runner === 'none' ? '' : `, runner ${r.runner}`}.`;
  if (r.status === 'failed_closed' && r.notes.length) return `${head} It could not be completed: ${r.notes.join('; ')}. CI's review decides.`;
  const findings = r.findings.map(f => `- ${f.severity}: ${f.category} (${f.file}:${f.line}, ${f.confidence} confidence)`);
  return [head, ...(findings.length ? findings : ['No grounded findings.']), ...(r.dropped_ungrounded ? [`${r.dropped_ungrounded} finding(s) were dropped because their quoted evidence was not in the diff.`] : []), 'This is advice; CI runs the review of record.'].join('\n');
}

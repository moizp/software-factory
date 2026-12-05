import { runModelCodeCheck } from '../model-code-run';
import { GateResult } from './gates';

/**
 * F6-6: the factory's own checks that read a worktree, run in this process because they only read and parse the project's
 * text (the TypeScript parser never runs the project's code), so they need no sandbox and no `ts-node` inside one.
 * `null` means the check does not apply to the project (no model, no core files yet).
 */
export type InProcessCheck = (worktree: string) => GateResult | null;

/** `npm run model:code-check` on the worktree: the code may not allow a state or move the domain model lacks. */
export const modelCodeGate: InProcessCheck = worktree => {
  const t0 = Date.now();
  const run = runModelCodeCheck(worktree);
  if (run.status === 'skipped') return null;
  const ok = run.status === 'done' && !run.failed;
  return { name: 'model:code-check', command: 'model:code-check', ok, status: 'ran', code: ok ? 0 : run.status === 'invalid' ? 2 : 1, ms: Date.now() - t0, tail: run.message.trimEnd().split('\n').slice(-40).join('\n').slice(-4000) };
};

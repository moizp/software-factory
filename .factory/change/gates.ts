import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { Argv } from './sandbox';

/**
 * F6-3, change mode: the gates a change must pass in its worktree, run for real. This is what the T1 loop calls after each
 * step and what the reviewer is shown. The plan's `automated_checks` are agent-written text, so they are run only if they
 * are a plain, known command (no shell, no operators, no redirects); anything else is reported as refused, not run.
 */

export interface GateResult {
  name: string;
  command: string;
  ok: boolean;
  /** 'ran' with an exit code, or why it did not run. */
  status: 'ran' | 'timeout' | 'refused' | 'missing';
  code: number | null;
  ms: number;
  /** The last lines of output, which is where a failure says why. */
  tail: string;
}

export interface GateReport { ok: boolean; results: GateResult[] }

// ---- which commands may run ------------------------------------------------------------------------------------------

/** Programs a plan's automated check may start, and what may follow `npm` and `npx`. */
const NPM_SUBCOMMANDS = ['run', 'test', 'ci', 'ls'];
const NPX_TOOLS = ['tsc', 'vitest', 'jest', 'prettier', 'eslint', 'svelte-check', 'playwright', 'ts-node'];
const NODE_ALLOWED = [/^--test(?:\s|$)/];
const SHELL_CHARACTERS = /[;&|<>`$(){}\\!*?~#\n\r"']/;

export type ParsedCheck = { ok: true; argv: Argv } | { ok: false; reason: string };

/** `npm test -- auth` becomes ['npm','test','--','auth']. Refuses shell syntax, unknown programs and install-like commands. */
export function parseCheck(command: string): ParsedCheck {
  const text = command.trim();
  if (!text) return { ok: false, reason: 'the command is empty' };
  if (SHELL_CHARACTERS.test(text)) return { ok: false, reason: 'it uses shell syntax (operators, quotes, redirects or substitutions); give a plain command' };
  const parts = text.split(/\s+/);
  const [program, sub] = parts;
  if (program === 'npm') {
    if (!NPM_SUBCOMMANDS.includes(sub)) return { ok: false, reason: `"npm ${sub ?? ''}" is not an allowed check (allowed: ${NPM_SUBCOMMANDS.map(s => `npm ${s}`).join(', ')})` };
    if (sub === 'ci' && !parts.includes('--ignore-scripts')) return { ok: false, reason: '"npm ci" needs --ignore-scripts, so a dependency cannot run code at install' };
    if (sub === 'run' && !parts[2]) return { ok: false, reason: '"npm run" needs a script name' };
    return { ok: true, argv: { file: 'npm', args: parts.slice(1) } };
  }
  if (program === 'npx') {
    const tool = parts[1] === '--no-install' ? parts[2] : parts[1];
    if (!tool || !NPX_TOOLS.includes(tool)) return { ok: false, reason: `"npx ${tool ?? ''}" is not an allowed check (allowed: ${NPX_TOOLS.join(', ')})` };
    return { ok: true, argv: { file: 'npx', args: parts[1] === '--no-install' ? parts.slice(1) : ['--no-install', ...parts.slice(1)] } };
  }
  if (program === 'node') {
    if (!NODE_ALLOWED.some(r => r.test(parts.slice(1).join(' ')))) return { ok: false, reason: 'only "node --test" is an allowed use of node' };
    return { ok: true, argv: { file: 'node', args: parts.slice(1) } };
  }
  return { ok: false, reason: `"${program}" is not an allowed check; use npm, npx or node --test` };
}

// ---- the standard set ------------------------------------------------------------------------------------------------

/** The project's own checks that exist, in order: one command that runs them all when there is one, else each by name. */
export const STANDARD_SCRIPTS = ['format:check', 'lint', 'check', 'test', 'css:check', 'compat:check'];

export function standardChecks(worktree: string): Array<{ name: string; command: string }> {
  let scripts: Record<string, string> = {};
  try { scripts = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf-8')).scripts ?? {}; } catch { return []; }
  if (scripts['check:all']) return [{ name: 'check:all', command: 'npm run check:all' }];
  return STANDARD_SCRIPTS.filter(s => scripts[s]).map(s => ({ name: s, command: `npm run ${s}` }));
}

// ---- running ---------------------------------------------------------------------------------------------------------

const lastLines = (text: string, n = 40): string => text.trimEnd().split('\n').slice(-n).join('\n').slice(-4000);

export interface RunOptions {
  worktree: string;
  /** Environment for every command. Pass a scrubbed one: the gates run the change's own code. */
  env: Record<string, string>;
  /** Wraps a command, for example in the sandbox. Without it the command runs directly. */
  wrap?: (argv: Argv) => Argv;
  timeoutMs?: number;
  /** Extra checks, such as the plan's automated_checks. Run after the standard ones. */
  extra?: string[];
  /** Factory checks that read the worktree (boundaries:check, model:code-check): `{name, argv}` run with the worktree as cwd. */
  factoryChecks?: Array<{ name: string; argv: Argv }>;
  stopOnFailure?: boolean;
}

export function runGates(o: RunOptions): GateReport {
  const results: GateResult[] = [];
  const timeout = o.timeoutMs ?? 10 * 60_000;

  const exec = (name: string, command: string, argv: Argv): void => {
    const wrapped = o.wrap ? o.wrap(argv) : argv;
    const t0 = Date.now();
    const r = spawnSync(wrapped.file, wrapped.args, { cwd: o.worktree, env: o.env, encoding: 'utf-8', timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    const missing = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
    results.push({
      name, command,
      ok: r.status === 0 && !r.error,
      status: timedOut ? 'timeout' : missing ? 'missing' : 'ran',
      code: r.status,
      ms: Date.now() - t0,
      tail: lastLines(`${r.stdout ?? ''}${r.stderr ?? ''}${r.error && !timedOut ? `\n${r.error.message}` : ''}`)
    });
  };
  const refuse = (name: string, command: string, reason: string): void => {
    results.push({ name, command, ok: false, status: 'refused', code: null, ms: 0, tail: `not run: ${reason}` });
  };
  const stop = (): boolean => !!o.stopOnFailure && results.some(r => !r.ok);

  for (const c of standardChecks(o.worktree)) {
    if (stop()) break;
    const p = parseCheck(c.command);
    if (p.ok) exec(c.name, c.command, p.argv); else refuse(c.name, c.command, p.reason);
  }
  for (const f of o.factoryChecks ?? []) {
    if (stop()) break;
    exec(f.name, `${f.argv.file} ${f.argv.args.join(' ')}`, f.argv);
  }
  for (const command of [...new Set(o.extra ?? [])]) {
    if (stop()) break;
    const p = parseCheck(command);
    if (p.ok) exec(command, command, p.argv); else refuse(command, command, p.reason);
  }
  return { ok: results.length > 0 && results.every(r => r.ok), results };
}

export function renderGateReport(report: GateReport): string {
  if (report.results.length === 0) return 'No checks ran: the project has no check scripts and the plan named none. That is not a pass.';
  return report.results.map(r => {
    const state = r.ok ? 'pass' : r.status === 'timeout' ? 'timed out' : r.status === 'refused' ? 'not run' : r.status === 'missing' ? 'could not start' : `failed (exit ${r.code})`;
    return `- ${r.name}: ${state}${r.ms ? ` in ${(r.ms / 1000).toFixed(1)} s` : ''}${r.ok ? '' : `\n${r.tail.split('\n').map(l => `    ${l}`).join('\n')}`}`;
  }).join('\n');
}

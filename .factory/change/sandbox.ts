import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * F6-2, change mode: what a builder inherits and where it runs. No agent is started here. Two parts:
 *
 *  - `scrubbedEnv` builds the builder's environment from an allowlist, so a token in the parent's environment is never
 *    inherited (the second of the four security questions in docs/CHANGE-MODE.md).
 *  - `wrapCommand` puts the command inside an OS-level sandbox where only the run's worktree and a throwaway HOME are
 *    writable and nothing else of the machine is visible (the first and third questions). If no sandbox is available the
 *    builder does not run: there is no unconfined fallback.
 */

// ---- environment -----------------------------------------------------------------------------------------------------

/** Variables a tool needs to run at all. Everything else is dropped. */
export const ENV_ALLOW = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'NO_COLOR', 'CI'];
/** The credentials a model call may need. Only the ones named by the caller are kept; GitHub tokens are never among them. */
export const MODEL_CREDENTIALS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];

export interface ScrubbedEnv {
  env: Record<string, string>;
  /** Names (never values) of what was dropped, so a run can say what the builder did not get. */
  dropped: string[];
}

export function scrubbedEnv(source: NodeJS.ProcessEnv, opts: { home: string; credentials?: string[]; extra?: Record<string, string> }): ScrubbedEnv {
  const credentials = (opts.credentials ?? []).filter(c => MODEL_CREDENTIALS.includes(c));
  const keep = new Set([...ENV_ALLOW, ...credentials]);
  const env: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (keep.has(k)) env[k] = v; else dropped.push(k);
  }
  env.HOME = opts.home;
  env.TMPDIR = '/tmp';
  for (const [k, v] of Object.entries(opts.extra ?? {})) {
    if (/token|secret|password|credential|api_?key/i.test(k) && !credentials.includes(k)) throw new Error(`"${k}" looks like a secret: pass a model credential through "credentials", never through "extra"`);
    env[k] = v;
  }
  return { env, dropped: dropped.sort() };
}

// ---- the sandbox -----------------------------------------------------------------------------------------------------

export type SandboxMode = 'bwrap' | 'external' | 'none';
export interface Sandbox { mode: SandboxMode; reason: string }

const BIND_ROOTS = ['/usr', '/bin', '/sbin', '/lib', '/lib64'];
/** The few files under /etc a tool needs for names and TLS to the model API. Nothing else of /etc is visible. */
const ETC_TRY = ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/ssl', '/etc/ca-certificates', '/etc/alternatives'];

function bwrapWorks(): boolean {
  const probe = spawnSync('bwrap', ['--unshare-all', '--ro-bind', '/usr', '/usr', ...rootBinds(), '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '/bin/true'], { encoding: 'utf-8' });
  return probe.status === 0;
}

/**
 * Which confinement is available. `FACTORY_SANDBOX=external` is the operator saying this whole process already runs in a
 * disposable, isolated environment (an ephemeral cloud job, a Railway sandbox); the factory cannot check that. Otherwise
 * bubblewrap is used if it is installed and works here; if not, `none`, and a builder is not started.
 */
export function detectSandbox(env: NodeJS.ProcessEnv = process.env): Sandbox {
  if ((env.FACTORY_SANDBOX ?? '').toLowerCase() === 'external') return { mode: 'external', reason: 'FACTORY_SANDBOX=external: the operator says this process already runs in an isolated, disposable environment' };
  try {
    execFileSync('bwrap', ['--version'], { stdio: 'ignore' });
  } catch {
    return { mode: 'none', reason: 'bubblewrap (bwrap) is not installed. Install it, or set FACTORY_SANDBOX=external when the run is already inside an isolated, disposable environment' };
  }
  return bwrapWorks()
    ? { mode: 'bwrap', reason: 'bubblewrap confines the command to its worktree' }
    : { mode: 'none', reason: 'bubblewrap is installed but cannot start here (user namespaces may be disabled). Run in an isolated, disposable environment and set FACTORY_SANDBOX=external' };
}

/** Read-only binds of the system directories, keeping a symlinked root (/bin -> usr/bin) a symlink. */
function rootBinds(): string[] {
  const args: string[] = [];
  for (const p of BIND_ROOTS) {
    if (p === '/usr') continue;
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink()) args.push('--symlink', fs.readlinkSync(p), p);
    else args.push('--ro-bind', p, p);
  }
  return args;
}

const dangerous = (p: string): boolean => {
  const r = path.resolve(p);
  return r === '/' || r === os.homedir() || r === path.dirname(os.homedir()) || r === '/tmp' || r === '/etc' || r === '/usr';
};

export interface WrapOptions {
  worktree: string;
  /** A throwaway directory used as HOME. Created by the caller. */
  home: string;
  env: Record<string, string>;
  /** Directories that stay readable but not writable, for example where node is installed. */
  readOnly?: string[];
  file: string;
  args: string[];
}

export interface Argv { file: string; args: string[] }

/**
 * The argv that runs `file args` confined. With bubblewrap: no other mounts than the system directories (read-only), a few
 * files for names and TLS, the worktree and HOME (writable), a private /tmp, /proc and /dev; the environment is cleared and
 * set again from `env`; the process dies with its parent; the network stays on, because the model API needs it. With
 * `external` the command runs as it is. With `none` this throws: a builder is never run unconfined.
 */
export function wrapCommand(sandbox: Sandbox, o: WrapOptions): Argv {
  if (sandbox.mode === 'none') throw new Error(`refusing to run a builder unconfined: ${sandbox.reason}`);
  if (sandbox.mode === 'external') return { file: o.file, args: o.args };
  for (const [label, p] of [['worktree', o.worktree], ['home', o.home]] as const) {
    if (!path.isAbsolute(p) || p.split(path.sep).includes('..')) throw new Error(`the ${label} must be an absolute path without ".."`);
    if (dangerous(p)) throw new Error(`the ${label} "${p}" is a directory that must not be exposed to a builder`);
  }
  if (path.resolve(o.worktree) === path.resolve(o.home) || path.resolve(o.home).startsWith(`${path.resolve(o.worktree)}${path.sep}`) || path.resolve(o.worktree).startsWith(`${path.resolve(o.home)}${path.sep}`)) {
    throw new Error('the worktree and HOME must be separate directories');
  }
  const args = ['--die-with-parent', '--unshare-all', '--share-net', '--clearenv', '--ro-bind', '/usr', '/usr', ...rootBinds(), '--tmpfs', '/tmp'];
  for (const f of ETC_TRY) if (fs.existsSync(f)) args.push('--ro-bind', f, f);
  for (const d of o.readOnly ?? []) {
    if (!path.isAbsolute(d) || dangerous(d)) throw new Error(`"${d}" cannot be a read-only mount`);
    if (fs.existsSync(d)) args.push('--ro-bind', d, d);
  }
  args.push('--proc', '/proc', '--dev', '/dev', '--bind', o.worktree, o.worktree, '--bind', o.home, o.home, '--chdir', o.worktree);
  for (const [k, v] of Object.entries(o.env)) args.push('--setenv', k, v);
  args.push('--', o.file, ...o.args);
  return { file: 'bwrap', args };
}

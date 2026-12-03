import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { lintCommitMessage } from '../gate/commit-lint';
import { loadPolicy, globToRegExp } from '../policy-engine';
import { normalizePath } from '../plan';

/**
 * F6-1, change mode: a git worktree per run, in which a patch is applied and committed. Nothing here gives an agent a
 * tool or runs a model: it is the part of change mode that decides what may reach the repository. A patch is applied only
 * if every file it touches is one the approved plan listed and none is a protected path; it is committed as the
 * project's identity with git hooks switched off (a hook that changes the author is not accepted); and the repository's
 * own checkout is never touched.
 */

export interface RunWorktree {
  repoDir: string;
  dir: string;
  branch: string;
  baseRef: string;
}

export interface Identity { name: string; email: string }

const run = (cwd: string, args: string[], input?: string): string =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function branchExists(repoDir: string, branch: string): boolean {
  try { run(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]); return true; } catch { return false; }
}

/**
 * Creates `factory/<runId>` from `baseRef` in `<root>/<runId>`. The repository's checked-out branch and working tree are
 * left alone. Refuses an id that could climb out of `root` or collide with an existing branch or directory.
 */
export function createWorktree(opts: { repoDir: string; runId: string; baseRef?: string; root: string }): RunWorktree {
  if (!RUN_ID.test(opts.runId) || opts.runId.includes('..')) throw new Error(`run id "${opts.runId}" is not a safe name (letters, digits, dot, dash and underscore, at most 64)`);
  const baseRef = opts.baseRef ?? 'origin/main';
  const branch = `factory/${opts.runId}`;
  const dir = path.join(path.resolve(opts.root), opts.runId);
  if (fs.existsSync(dir)) throw new Error(`${dir} already exists`);
  if (branchExists(opts.repoDir, branch)) throw new Error(`the branch ${branch} already exists`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  run(opts.repoDir, ['worktree', 'add', '-q', '-b', branch, dir, baseRef]);
  return { repoDir: opts.repoDir, dir, branch, baseRef };
}

export function removeWorktree(wt: RunWorktree, opts: { deleteBranch?: boolean } = {}): void {
  run(wt.repoDir, ['worktree', 'remove', '--force', wt.dir]);
  if (opts.deleteBranch) run(wt.repoDir, ['branch', '-D', wt.branch]);
}

// ---- patches ---------------------------------------------------------------------------------------------------------

export const PATCH_LIMITS = { bytes: 512 * 1024, files: 40 };

export interface PatchCheck { ok: true; files: string[] }
export interface PatchRefusal { ok: false; error: string }

/**
 * The files a unified diff touches (both sides of a rename or copy), or a refusal for anything that is not a plain text
 * change: binary patches, symlinks, mode changes, quoted paths, `.git`, paths outside the project, too large.
 */
export function patchFiles(patch: string): PatchCheck | PatchRefusal {
  if (!patch.trim()) return { ok: false, error: 'the patch is empty' };
  if (Buffer.byteLength(patch) > PATCH_LIMITS.bytes) return { ok: false, error: `the patch is larger than ${PATCH_LIMITS.bytes / 1024} KB: split the work` };
  if (/^GIT binary patch$|^Binary files /m.test(patch)) return { ok: false, error: 'binary changes are not accepted' };
  if (/^(?:new|old|deleted) (?:file )?mode 120000$|^(?:old|new) mode |^new file mode 100755$/m.test(patch)) return { ok: false, error: 'symlinks, executable files and file mode changes are not accepted' };
  if (/^diff --git "/m.test(patch)) return { ok: false, error: 'a quoted path (an unusual character in a file name) is not accepted' };
  const files = new Set<string>();
  const add = (raw: string): string | null => {
    if (raw === '/dev/null') return null;
    const clean = normalizePath(raw);
    return clean;
  };
  let sawHeader = false;
  for (const line of patch.split('\n')) {
    const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (m) {
      sawHeader = true;
      for (const p of [m[1], m[2]]) {
        const clean = add(p);
        if (clean === null || clean === '.git' || clean.startsWith('.git/')) return { ok: false, error: `the patch touches "${p}", which is outside the project or inside .git` };
        files.add(clean);
      }
      continue;
    }
    const r = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
    if (r) {
      const clean = add(r[1]);
      if (clean === null || clean === '.git' || clean.startsWith('.git/')) return { ok: false, error: `the patch touches "${r[1]}", which is outside the project or inside .git` };
      files.add(clean);
    }
  }
  if (!sawHeader) return { ok: false, error: 'the patch has no "diff --git" header: send a git diff' };
  if (files.size > PATCH_LIMITS.files) return { ok: false, error: `the patch touches ${files.size} files (limit ${PATCH_LIMITS.files}): split the work` };
  return { ok: true, files: [...files].sort() };
}

/** Which of the patch's files the plan did not list, and which are protected paths (read from the base branch's policy). */
export function patchProblems(files: string[], opts: { planned: string[]; protectedPaths: string[] }): string[] {
  const planned = new Set(opts.planned.map(p => normalizePath(p)).filter((p): p is string => !!p));
  const protectedRe = opts.protectedPaths.map(globToRegExp);
  const problems: string[] = [];
  const guarded = files.filter(f => protectedRe.some(r => r.test(f)));
  if (guarded.length) problems.push(`protected path(s): ${guarded.join(', ')}. A person changes these, not a run`);
  const unplanned = files.filter(f => !planned.has(f) && !guarded.includes(f));
  if (unplanned.length) problems.push(`not in the approved plan: ${unplanned.join(', ')}. Add them to the plan for a person to approve first`);
  return problems;
}

export type ApplyResult = { ok: true; files: string[] } | { ok: false; error: string };

/** Applies a patch in the worktree if, and only if, it is plain text, planned and touches nothing protected. All or nothing. */
export function applyPatch(wt: RunWorktree, patch: string, opts: { planned: string[]; protectedPaths?: string[] }): ApplyResult {
  const parsed = patchFiles(patch);
  if (!parsed.ok) return parsed;
  const protectedPaths = opts.protectedPaths ?? loadPolicy(wt.baseRef, wt.repoDir).protected_paths;
  const problems = patchProblems(parsed.files, { planned: opts.planned, protectedPaths });
  if (problems.length) return { ok: false, error: problems.join('; ') };
  const text = patch.endsWith('\n') ? patch : `${patch}\n`;
  try { run(wt.dir, ['apply', '--check', '--whitespace=nowarn', '-'], text); }
  catch (e) { return { ok: false, error: `the patch does not apply to ${wt.baseRef}: ${firstLine(e)}` }; }
  run(wt.dir, ['apply', '--whitespace=nowarn', '-'], text);
  return { ok: true, files: parsed.files };
}

const firstLine = (e: unknown): string => String((e as { stderr?: string }).stderr ?? (e as Error).message).trim().split('\n')[0];

// ---- commits and diffs -----------------------------------------------------------------------------------------------

/** The identity to commit as: `git_identity` in project.config.json, or FACTORY_GIT_IDENTITY="Name <email>". Null when neither is set. */
export function loadIdentity(cwd: string, env: NodeJS.ProcessEnv = process.env): Identity | null {
  const m = /^\s*(.+?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(env.FACTORY_GIT_IDENTITY ?? '');
  if (m) return { name: m[1], email: m[2] };
  try {
    const g = JSON.parse(fs.readFileSync(path.join(cwd, 'project.config.json'), 'utf-8')).git_identity;
    return g && g.name && g.email ? { name: String(g.name), email: String(g.email) } : null;
  } catch { return null; }
}

/**
 * Commits everything in the worktree as `identity` (author and committer), with a one-line conventional message and git
 * hooks off. Returns the sha, or null when nothing changed. Refuses a message that breaks the commit rules.
 */
export function commitAll(wt: RunWorktree, message: string, identity: Identity | null): string | null {
  if (!identity) throw new Error('no git identity: set git_identity in project.config.json (or FACTORY_GIT_IDENTITY); the owner decides who commits');
  const report = lintCommitMessage(message);
  if (report.errors.length) throw new Error(`the commit message breaks the rules: ${report.errors.join('; ')}`);
  run(wt.dir, ['add', '-A']);
  if (run(wt.dir, ['status', '--porcelain']) === '') return null;
  const env = { ...process.env, GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email };
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message.trim()], { cwd: wt.dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  return run(wt.dir, ['rev-parse', 'HEAD']);
}

/** The change as the reviewer should see it: the real diff against the base, and the files it touches. */
export function diffAgainstBase(wt: RunWorktree): { diff: string; files: string[] } {
  const range = `${wt.baseRef}...HEAD`;
  const names = run(wt.dir, ['diff', '--name-only', '--no-renames', range]);
  return { diff: execFileSync('git', ['diff', '--no-renames', range], { cwd: wt.dir, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 }), files: names ? names.split('\n') : [] };
}

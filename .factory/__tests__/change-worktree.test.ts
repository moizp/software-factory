import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PATCH_LIMITS, applyPatch, commitAll, createWorktree, diffAgainstBase, loadIdentity, patchFiles, patchProblems, removeWorktree } from '../change/worktree';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'change-wt-'));
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const ME = { name: 'moizp', email: 'amoizp@yahoo.com' };

/** A repository with a `main` branch, an origin it can use as base, and a few files, one of them protected. */
function repo(): string {
  const d = tmp();
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'config', 'user.name', 'someone-else'); git(d, 'config', 'user.email', 'else@example.com');
  fs.mkdirSync(path.join(d, 'src', 'lib', 'core'), { recursive: true });
  fs.mkdirSync(path.join(d, '.github', 'workflows'), { recursive: true });
  fs.mkdirSync(path.join(d, '.factory'), { recursive: true });
  fs.writeFileSync(path.join(d, 'src', 'lib', 'core', 'invoice.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(d, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
  fs.writeFileSync(path.join(d, '.factory', 'policy.json'), JSON.stringify({ version: 1, default: { auto_merge: true, approvals: 1, require: ['ci'] }, protected_paths: ['.github/**', '.factory/**'], rules: [] }));
  git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', 'chore: start');
  git(d, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return d;
}
/** A real unified diff made by editing a copy, so the tests patch with what git itself writes. */
function diffOf(d: string, edit: (dir: string) => void): string {
  const copy = tmp();
  git(d, 'worktree', 'add', '-q', '--detach', copy, 'HEAD');
  edit(copy);
  git(copy, 'add', '-A');
  const diff = execFileSync('git', ['diff', '--cached', '--no-renames'], { cwd: copy, encoding: 'utf-8' });
  git(d, 'worktree', 'remove', '--force', copy);
  return diff;
}
const PLANNED = ['src/lib/core/invoice.ts', 'src/lib/core/line.ts'];
const edit = (d: string) => diffOf(d, c => fs.writeFileSync(path.join(c, 'src', 'lib', 'core', 'invoice.ts'), 'export const a = 2;\n'));

describe('the run worktree', () => {
  it('is made from the base on its own branch and leaves the repository checkout alone', () => {
    const d = repo();
    const before = { branch: git(d, 'branch', '--show-current'), head: git(d, 'rev-parse', 'HEAD'), status: git(d, 'status', '--porcelain') };
    const wt = createWorktree({ repoDir: d, runId: 'run-1', root: path.join(tmp(), 'wts') });
    expect(wt.branch).toBe('factory/run-1');
    expect(git(wt.dir, 'branch', '--show-current')).toBe('factory/run-1');
    expect(fs.readFileSync(path.join(wt.dir, 'src', 'lib', 'core', 'invoice.ts'), 'utf-8')).toBe('export const a = 1;\n');
    expect({ branch: git(d, 'branch', '--show-current'), head: git(d, 'rev-parse', 'HEAD'), status: git(d, 'status', '--porcelain') }).toEqual(before);
    removeWorktree(wt, { deleteBranch: true });
    expect(fs.existsSync(wt.dir)).toBe(false);
    expect(git(d, 'branch', '--list', 'factory/run-1')).toBe('');
  });
  it('refuses an unsafe run id, an existing branch and an existing directory', () => {
    const d = repo();
    const root = path.join(tmp(), 'wts');
    for (const id of ['../x', 'a/b', '', '.hidden', 'a..b', 'x'.repeat(65)]) expect(() => createWorktree({ repoDir: d, runId: id, root })).toThrow(/not a safe name/);
    createWorktree({ repoDir: d, runId: 'run-2', root });
    expect(() => createWorktree({ repoDir: d, runId: 'run-2', root })).toThrow(/already exists/);
    git(d, 'branch', 'factory/run-3');
    expect(() => createWorktree({ repoDir: d, runId: 'run-3', root })).toThrow(/branch factory\/run-3 already exists/);
  });
});

describe('what a patch may touch', () => {
  it('reads the files a diff touches, both sides of a rename', () => {
    const d = repo();
    expect(patchFiles(edit(d))).toEqual({ ok: true, files: ['src/lib/core/invoice.ts'] });
    const created = diffOf(d, c => fs.writeFileSync(path.join(c, 'src', 'lib', 'core', 'line.ts'), 'export const b = 1;\n'));
    expect(patchFiles(created)).toEqual({ ok: true, files: ['src/lib/core/line.ts'] });
    const rename = 'diff --git a/src/a.ts b/src/b.ts\nsimilarity index 100%\nrename from src/a.ts\nrename to src/b.ts\n';
    expect(patchFiles(rename)).toEqual({ ok: true, files: ['src/a.ts', 'src/b.ts'] });
  });
  it('refuses what is not a plain text change', () => {
    const refused = (patch: string) => { const r = patchFiles(patch); return r.ok ? 'ok' : r.error; };
    expect(refused('')).toContain('empty');
    expect(refused('just words')).toContain('no "diff --git" header');
    expect(refused('diff --git a/x b/x\nGIT binary patch\nliteral 1\n')).toContain('binary');
    expect(refused('diff --git a/x b/x\nnew file mode 120000\n')).toContain('symlinks');
    expect(refused('diff --git a/x b/x\nnew file mode 100755\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+#!/bin/sh\n')).toContain('executable');
    expect(refused('diff --git a/x b/x\nold mode 100644\nnew mode 100755\n')).toContain('mode changes');
    expect(refused('diff --git "a/we\\ird" "b/we\\ird"\n')).toContain('quoted path');
    expect(refused('diff --git a/.git/hooks/pre-commit b/.git/hooks/pre-commit\n')).toContain('outside the project or inside .git');
    expect(refused('diff --git a/../etc/passwd b/../etc/passwd\n')).toContain('outside the project');
    expect(refused('diff --git a//abs b//abs\n')).toContain('outside the project');
    expect(refused('x'.repeat(PATCH_LIMITS.bytes + 1))).toContain('larger than');
    const many = Array.from({ length: PATCH_LIMITS.files + 1 }, (_, i) => `diff --git a/f${i}.ts b/f${i}.ts\n`).join('');
    expect(refused(many)).toContain('limit');
  });
  it('names what is unplanned and what is protected', () => {
    expect(patchProblems(['src/a.ts'], { planned: ['src/a.ts'], protectedPaths: ['.github/**'] })).toEqual([]);
    expect(patchProblems(['src/b.ts'], { planned: ['./src/a.ts'], protectedPaths: [] })[0]).toContain('not in the approved plan: src/b.ts');
    const p = patchProblems(['.github/workflows/ci.yml', 'src/b.ts'], { planned: ['.github/workflows/ci.yml'], protectedPaths: ['.github/**'] });
    expect(p[0]).toContain('protected path(s): .github/workflows/ci.yml');
    expect(p[1]).toContain('not in the approved plan: src/b.ts');
  });
});

describe('applying a patch', () => {
  const setup = () => { const d = repo(); return { d, wt: createWorktree({ repoDir: d, runId: `r-${Math.random().toString(36).slice(2, 8)}`, root: path.join(tmp(), 'wts') }) }; };

  it('applies a planned change in the worktree and nowhere else', () => {
    const { d, wt } = setup();
    const r = applyPatch(wt, edit(d), { planned: PLANNED });
    expect(r).toEqual({ ok: true, files: ['src/lib/core/invoice.ts'] });
    expect(fs.readFileSync(path.join(wt.dir, 'src', 'lib', 'core', 'invoice.ts'), 'utf-8')).toBe('export const a = 2;\n');
    expect(fs.readFileSync(path.join(d, 'src', 'lib', 'core', 'invoice.ts'), 'utf-8')).toBe('export const a = 1;\n');
  });
  it('applies a new file and a deletion that the plan lists', () => {
    const { d, wt } = setup();
    const made = diffOf(d, c => { fs.writeFileSync(path.join(c, 'src', 'lib', 'core', 'line.ts'), 'export const b = 1;\n'); fs.rmSync(path.join(c, 'src', 'lib', 'core', 'invoice.ts')); });
    expect(applyPatch(wt, made, { planned: PLANNED }).ok).toBe(true);
    expect(fs.existsSync(path.join(wt.dir, 'src', 'lib', 'core', 'line.ts'))).toBe(true);
    expect(fs.existsSync(path.join(wt.dir, 'src', 'lib', 'core', 'invoice.ts'))).toBe(false);
  });
  it('refuses a file the plan did not list, and changes nothing', () => {
    const { d, wt } = setup();
    const other = diffOf(d, c => fs.writeFileSync(path.join(c, 'src', 'other.ts'), 'x\n'));
    const r = applyPatch(wt, other, { planned: PLANNED });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('not in the approved plan: src/other.ts') });
    expect(git(wt.dir, 'status', '--porcelain')).toBe('');
  });
  it('refuses a protected path even when the plan lists it, reading the policy from the base branch', () => {
    const { d, wt } = setup();
    const wf = diffOf(d, c => fs.writeFileSync(path.join(c, '.github', 'workflows', 'ci.yml'), 'name: pwned\n'));
    const r = applyPatch(wt, wf, { planned: ['.github/workflows/ci.yml'] });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('protected path(s): .github/workflows/ci.yml') });
    expect(fs.readFileSync(path.join(wt.dir, '.github', 'workflows', 'ci.yml'), 'utf-8')).toBe('name: ci\n');
  });
  it('is all or nothing: a patch with one planned and one protected file changes neither', () => {
    const { d, wt } = setup();
    const both = diffOf(d, c => { fs.writeFileSync(path.join(c, 'src', 'lib', 'core', 'invoice.ts'), 'export const a = 9;\n'); fs.writeFileSync(path.join(c, '.factory', 'policy.json'), '{}'); });
    expect(applyPatch(wt, both, { planned: [...PLANNED, '.factory/policy.json'] }).ok).toBe(false);
    expect(fs.readFileSync(path.join(wt.dir, 'src', 'lib', 'core', 'invoice.ts'), 'utf-8')).toBe('export const a = 1;\n');
  });
  it('refuses a patch that does not apply to the base, naming why, and changes nothing', () => {
    const { d, wt } = setup();
    const stale = edit(d).replace('-export const a = 1;', '-export const a = 7;');
    const r = applyPatch(wt, stale, { planned: PLANNED });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('does not apply to origin/main') });
    expect(git(wt.dir, 'status', '--porcelain')).toBe('');
  });
});

describe('committing and the diff', () => {
  const ready = () => {
    const d = repo();
    const wt = createWorktree({ repoDir: d, runId: `c-${Math.random().toString(36).slice(2, 8)}`, root: path.join(tmp(), 'wts') });
    applyPatch(wt, edit(d), { planned: PLANNED });
    return { d, wt };
  };
  it('commits as the project identity, as author and committer, whatever git is configured with', () => {
    const { wt } = ready();
    const sha = commitAll(wt, 'feat: raise the constant', ME);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(wt.dir, 'log', '-1', '--format=%an <%ae> | %cn <%ce>')).toBe('moizp <amoizp@yahoo.com> | moizp <amoizp@yahoo.com>');
    expect(git(wt.dir, 'log', '-1', '--format=%B')).toBe('feat: raise the constant');
  });
  it('does not run git hooks, so a hook cannot change the author or block the commit', () => {
    const { d, wt } = ready();
    const hooks = path.join(d, '.git', 'hooks');
    fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(hooks, 'commit-msg'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(commitAll(wt, 'feat: raise the constant', ME)).toMatch(/^[0-9a-f]{40}$/);
  });
  it('refuses without an identity, and a message that breaks the commit rules', () => {
    const { wt } = ready();
    expect(() => commitAll(wt, 'feat: raise the constant', null)).toThrow(/no git identity/);
    expect(() => commitAll(wt, 'raised the constant', ME)).toThrow(/breaks the rules/);
    expect(() => commitAll(wt, 'feat: raise it\n\nCo-Authored-By: Claude <x@y.z>', ME)).toThrow(/breaks the rules/);
    expect(git(wt.dir, 'log', '--oneline').split('\n')).toHaveLength(1);
  });
  it('returns null when nothing changed', () => {
    const d = repo();
    const wt = createWorktree({ repoDir: d, runId: 'empty', root: path.join(tmp(), 'wts') });
    expect(commitAll(wt, 'feat: nothing', ME)).toBeNull();
  });
  it('gives the reviewer the real diff against the base, and its files', () => {
    const { wt } = ready();
    commitAll(wt, 'feat: raise the constant', ME);
    const { diff, files } = diffAgainstBase(wt);
    expect(files).toEqual(['src/lib/core/invoice.ts']);
    expect(diff).toContain('-export const a = 1;');
    expect(diff).toContain('+export const a = 2;');
  });
  it('reads the identity from project.config.json or the environment', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'project.config.json'), JSON.stringify({ git_identity: ME }));
    expect(loadIdentity(d, {})).toEqual(ME);
    expect(loadIdentity(d, { FACTORY_GIT_IDENTITY: 'Other Name <other@example.com>' })).toEqual({ name: 'Other Name', email: 'other@example.com' });
    expect(loadIdentity(tmp(), {})).toBeNull();
  });
});

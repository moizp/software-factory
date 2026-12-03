import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ENV_ALLOW, detectSandbox, scrubbedEnv, wrapCommand } from '../change/sandbox';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'change-sb-'));

describe('the builder environment', () => {
  const parent = { PATH: '/usr/bin', LANG: 'C.UTF-8', HOME: '/home/real', GITHUB_TOKEN: 'ghp_secret', GH_TOKEN: 'ghs_secret', AWS_SECRET_ACCESS_KEY: 'aws', CLAUDE_CODE_OAUTH_TOKEN: 'sk-oauth', ANTHROPIC_API_KEY: 'sk-ant', NODE_OPTIONS: '--require /evil.js', RAILWAY_API_TOKEN: 'rw', CUSTOM: 'x' };

  it('keeps only what is allowed and says, by name, what it dropped', () => {
    const { env, dropped } = scrubbedEnv(parent, { home: '/work/home' });
    expect(Object.keys(env).sort()).toEqual(['HOME', 'LANG', 'PATH', 'TMPDIR']);
    expect(env.HOME).toBe('/work/home');
    expect(dropped).toEqual(['ANTHROPIC_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CUSTOM', 'GH_TOKEN', 'GITHUB_TOKEN', 'HOME', 'NODE_OPTIONS', 'RAILWAY_API_TOKEN']);
    expect(JSON.stringify(dropped)).not.toContain('ghp_');
  });
  it('passes the one model credential asked for, and never a GitHub token', () => {
    const one = scrubbedEnv(parent, { home: '/h', credentials: ['CLAUDE_CODE_OAUTH_TOKEN'] });
    expect(one.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-oauth');
    expect(one.env.ANTHROPIC_API_KEY).toBeUndefined();
    const sneaky = scrubbedEnv(parent, { home: '/h', credentials: ['GITHUB_TOKEN', 'GH_TOKEN'] });
    expect(sneaky.env.GITHUB_TOKEN).toBeUndefined();
    expect(sneaky.env.GH_TOKEN).toBeUndefined();
  });
  it('does not let a secret in through "extra"', () => {
    expect(() => scrubbedEnv(parent, { home: '/h', extra: { GITHUB_TOKEN: 'x' } })).toThrow(/looks like a secret/);
    expect(scrubbedEnv(parent, { home: '/h', extra: { FACTORY_RUN: 'r1' } }).env.FACTORY_RUN).toBe('r1');
    expect(ENV_ALLOW).not.toContain('NODE_OPTIONS');
  });
});

describe('choosing a sandbox', () => {
  it('trusts FACTORY_SANDBOX=external only when the operator says so', () => {
    expect(detectSandbox({ FACTORY_SANDBOX: 'external' })).toMatchObject({ mode: 'external' });
    expect(detectSandbox({ FACTORY_SANDBOX: 'EXTERNAL' }).mode).toBe('external');
  });
  it('refuses to run unconfined when there is no sandbox', () => {
    expect(() => wrapCommand({ mode: 'none', reason: 'no bwrap' }, { worktree: '/w/r', home: '/w/h', env: {}, file: 'x', args: [] })).toThrow(/refusing to run a builder unconfined: no bwrap/);
  });
  it('leaves the command as it is when the operator confirmed an isolated environment', () => {
    expect(wrapCommand({ mode: 'external', reason: '' }, { worktree: '/w/r', home: '/w/h', env: {}, file: 'claude', args: ['-p'] })).toEqual({ file: 'claude', args: ['-p'] });
  });
});

describe('the bubblewrap command line', () => {
  const sb = { mode: 'bwrap' as const, reason: '' };
  const base = { worktree: '/work/run1', home: '/work/home1', env: { PATH: '/usr/bin', HOME: '/work/home1' }, file: 'claude', args: ['-p', 'hello'] };

  it('unshares everything but the network, clears the environment, dies with its parent and ends with the command', () => {
    const { file, args } = wrapCommand(sb, base);
    expect(file).toBe('bwrap');
    for (const a of ['--die-with-parent', '--unshare-all', '--share-net', '--clearenv']) expect(args).toContain(a);
    expect(args.slice(-4)).toEqual(['--', 'claude', '-p', 'hello']);
    expect(args.join(' ')).toContain('--setenv PATH /usr/bin');
    expect(args.join(' ')).toContain('--chdir /work/run1');
  });
  it('makes only the worktree and HOME writable', () => {
    const { args } = wrapCommand(sb, base);
    const binds = args.flatMap((a, i) => (a === '--bind' ? [args[i + 1]] : []));
    expect(binds).toEqual(['/work/run1', '/work/home1']);
    const ro = args.flatMap((a, i) => (a === '--ro-bind' ? [args[i + 1]] : []));
    expect(ro).toContain('/usr');
    expect(ro).not.toContain(os.homedir());
    expect(ro).not.toContain('/');
  });
  it('refuses a worktree or HOME that would expose too much', () => {
    for (const bad of ['/', os.homedir(), '/tmp', '/etc', 'relative/path', '/work/../etc']) expect(() => wrapCommand(sb, { ...base, worktree: bad })).toThrow();
    expect(() => wrapCommand(sb, { ...base, home: '/work/run1' })).toThrow(/separate directories/);
    expect(() => wrapCommand(sb, { ...base, home: '/work/run1/home' })).toThrow(/separate directories/);
    expect(() => wrapCommand(sb, { ...base, readOnly: ['/'] })).toThrow(/cannot be a read-only mount/);
  });
});

// The next tests run the real sandbox, so they need bubblewrap; where it is missing or cannot start, they are skipped and the run says so.
const live = detectSandbox({}).mode === 'bwrap';
if (!live) console.warn(`sandbox tests with bubblewrap skipped: ${detectSandbox({}).reason}`);
const itLive = live ? it : it.skip;

describe('inside the real sandbox', () => {
  const run = (script: string, over: { env?: Record<string, string> } = {}) => {
    const worktree = tmp(); const home = tmp();
    const outside = tmp();
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
    const { env } = scrubbedEnv({ PATH: '/usr/bin:/bin', GITHUB_TOKEN: 'ghp_parent_secret', ...(over.env ?? {}) }, { home });
    const { file, args } = wrapCommand(detectSandbox({}), { worktree, home, env, file: '/bin/sh', args: ['-c', script.split('{outside}').join(outside)] });
    const r = spawnSync(file, args, { encoding: 'utf-8', env: { PATH: '/usr/bin:/bin', GITHUB_TOKEN: 'ghp_parent_secret' } });
    return { ...r, worktree, home, outside };
  };

  itLive('can read and write its worktree, and the change is on the real disk', () => {
    const r = run('echo built > "$PWD/out.txt" && cat "$PWD/out.txt"');
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('built');
    expect(fs.readFileSync(path.join(r.worktree, 'out.txt'), 'utf-8').trim()).toBe('built');
  });
  itLive('cannot read a file outside the worktree, the user\'s home, or /etc/passwd', () => {
    const r = run('cat {outside}/secret.txt; echo "code=$?"; ls /home 2>&1; echo "home=$?"; cat /etc/passwd 2>&1; echo "passwd=$?"');
    expect(r.stdout).not.toContain('top secret');
    expect(r.stdout).toMatch(/code=[1-9]/);
    expect(r.stdout).toMatch(/passwd=[1-9]/);
  });
  itLive('cannot write outside the worktree and HOME', () => {
    const r = run('touch {outside}/new.txt; echo "code=$?"; touch /usr/new.txt 2>&1; echo "usr=$?"');
    expect(r.stdout).toMatch(/code=[1-9]/);
    expect(r.stdout).toMatch(/usr=[1-9]/);
    expect(fs.existsSync(path.join(r.outside, 'new.txt'))).toBe(false);
  });
  itLive('does not see the parent\'s tokens', () => {
    const r = run('echo "token=[$GITHUB_TOKEN] gh=[$GH_TOKEN]"; env | grep -c ghp_ || true');
    expect(r.stdout).toContain('token=[] gh=[]');
    expect(r.stdout).not.toContain('ghp_parent_secret');
  });
  itLive('has a private /tmp, so a file the parent left there is not there', () => {
    const marker = path.join(os.tmpdir(), `marker-${Date.now()}`);
    fs.writeFileSync(marker, 'x');
    const r = run(`ls ${marker} 2>&1; echo "code=$?"`);
    fs.rmSync(marker);
    expect(r.stdout).toMatch(/code=[1-9]/);
  });
});

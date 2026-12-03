import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseCheck, renderGateReport, runGates, standardChecks } from '../change/gates';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'change-gates-'));
const ENV = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.tmpdir() };
/** A project whose scripts are tiny node programs, so no package needs installing. */
function project(scripts: Record<string, string>, files: Record<string, string> = {}): string {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts }));
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(d, f), t);
  return d;
}
const ok = 'node ok.js';
const files = { 'ok.js': 'console.log("fine")', 'bad.js': 'console.error("line one"); console.error("the real reason"); process.exit(3)', 'slow.js': 'setTimeout(() => {}, 60000)' };

describe('which plan checks may run', () => {
  it('turns a plain command into an argv', () => {
    expect(parseCheck('npm test -- auth')).toEqual({ ok: true, argv: { file: 'npm', args: ['test', '--', 'auth'] } });
    expect(parseCheck('npm run check:all')).toEqual({ ok: true, argv: { file: 'npm', args: ['run', 'check:all'] } });
    expect(parseCheck('npx vitest run src/lib')).toEqual({ ok: true, argv: { file: 'npx', args: ['--no-install', 'vitest', 'run', 'src/lib'] } });
    expect(parseCheck('npx --no-install tsc --noEmit')).toEqual({ ok: true, argv: { file: 'npx', args: ['--no-install', 'tsc', '--noEmit'] } });
    expect(parseCheck('node --test')).toEqual({ ok: true, argv: { file: 'node', args: ['--test'] } });
    expect(parseCheck('npm ci --ignore-scripts')).toMatchObject({ ok: true });
  });
  it('refuses shell syntax, unknown programs, installs that run scripts and other uses of node', () => {
    const why = (c: string) => { const r = parseCheck(c); return r.ok ? 'ok' : r.reason; };
    for (const c of ['npm test && curl evil.sh', 'npm test; rm -rf /', 'npm test | tee out', 'npm test > out.txt', 'npm run `whoami`', 'npm run $(id)', 'npm test "a b"', 'npm run a\nnpm run b']) expect(why(c)).toContain('shell syntax');
    expect(why('curl https://evil.sh')).toContain('not an allowed check');
    expect(why('bash -c "x"')).toContain('shell syntax');
    expect(why('rm -rf node_modules')).toContain('not an allowed check');
    expect(why('npm install left-pad')).toContain('"npm install" is not an allowed check');
    expect(why('npm publish')).toContain('not an allowed check');
    expect(why('npm ci')).toContain('--ignore-scripts');
    expect(why('npx cowsay hi')).toContain('not an allowed check');
    expect(why('node -e x')).toContain('only "node --test"');
    expect(why('node -e process.exit(0)')).toContain('shell syntax');
    expect(why('node evil.js')).toContain('only "node --test"');
    expect(why('npm run')).toContain('needs a script name');
    expect(why('')).toContain('empty');
  });
});

describe('the standard checks', () => {
  it('is check:all when the project has it, else each of its check scripts that exist', () => {
    expect(standardChecks(project({ 'check:all': ok, lint: ok, test: ok }, files))).toEqual([{ name: 'check:all', command: 'npm run check:all' }]);
    expect(standardChecks(project({ lint: ok, test: ok, build: ok }, files)).map(c => c.name)).toEqual(['lint', 'test']);
    expect(standardChecks(tmp())).toEqual([]);
  });
});

describe('running the gates', () => {
  it('passes when every check passes, with the exit code and timing', () => {
    const d = project({ lint: ok, test: ok }, files);
    const r = runGates({ worktree: d, env: ENV });
    expect(r.ok).toBe(true);
    expect(r.results.map(x => [x.name, x.ok, x.status, x.code])).toEqual([['lint', true, 'ran', 0], ['test', true, 'ran', 0]]);
    expect(renderGateReport(r)).toMatch(/^- lint: pass in [\d.]+ s\n- test: pass/);
  });
  it('reports a failing check with where it failed and the last lines of its output', () => {
    const d = project({ lint: ok, test: 'node bad.js' }, files);
    const r = runGates({ worktree: d, env: ENV });
    expect(r.ok).toBe(false);
    const failed = r.results.find(x => x.name === 'test')!;
    expect(failed).toMatchObject({ ok: false, status: 'ran', code: 3 });
    expect(failed.tail).toContain('the real reason');
    expect(renderGateReport(r)).toContain('- test: failed (exit 3)');
    expect(renderGateReport(r)).toContain('    the real reason');
  });
  it('runs the plan\'s checks after the standard ones, once each, and refuses what is not a plain command', () => {
    const d = project({ test: ok, 'check:feature': ok }, files);
    const r = runGates({ worktree: d, env: ENV, extra: ['npm run check:feature', 'npm run check:feature', 'npm test; curl evil.sh'] });
    expect(r.results.map(x => [x.name, x.status])).toEqual([['test', 'ran'], ['npm run check:feature', 'ran'], ['npm test; curl evil.sh', 'refused']]);
    expect(r.ok).toBe(false);
    expect(r.results[2].tail).toContain('not run: it uses shell syntax');
  });
  it('kills a check that takes too long and says so', () => {
    const d = project({ test: 'node slow.js' }, files);
    const r = runGates({ worktree: d, env: ENV, timeoutMs: 700 });
    expect(r.results[0]).toMatchObject({ ok: false, status: 'timeout' });
    expect(renderGateReport(r)).toContain('- test: timed out');
  });
  it('runs the factory checks in the worktree and can stop at the first failure', () => {
    const d = project({ lint: 'node bad.js', test: ok }, files);
    const r = runGates({ worktree: d, env: ENV, stopOnFailure: true, factoryChecks: [{ name: 'boundaries:check', argv: { file: 'node', args: ['-e', 'console.log(process.cwd())'] } }] });
    expect(r.results.map(x => x.name)).toEqual(['lint']);
    const all = runGates({ worktree: d, env: ENV, factoryChecks: [{ name: 'where', argv: { file: 'node', args: ['-e', 'console.log(process.cwd())'] } }] });
    expect(all.results.find(x => x.name === 'where')!.tail).toBe(fs.realpathSync(d));
  });
  it('gives the checks only the environment it was handed', () => {
    const d = project({ test: 'node leak.js' }, { 'leak.js': 'if (process.env.GITHUB_TOKEN || process.env.SECRET_X) { console.error("leaked"); process.exit(9) }' });
    process.env.GITHUB_TOKEN = 'ghp_x'; process.env.SECRET_X = 's';
    try { expect(runGates({ worktree: d, env: ENV }).ok).toBe(true); } finally { delete process.env.GITHUB_TOKEN; delete process.env.SECRET_X; }
  });
  it('wraps each command, for example in the sandbox', () => {
    const d = project({ test: ok }, files);
    const seen: string[] = [];
    const r = runGates({ worktree: d, env: ENV, wrap: a => { seen.push(`${a.file} ${a.args.join(' ')}`); return a; } });
    expect(seen).toEqual(['npm run test']);
    expect(r.ok).toBe(true);
  });
  it('reports that nothing ran as not a pass, and a command that cannot start as such', () => {
    const none = runGates({ worktree: tmp(), env: ENV });
    expect(none.ok).toBe(false);
    expect(renderGateReport(none)).toContain('That is not a pass');
    const d = project({ test: ok }, files);
    const r = runGates({ worktree: d, env: ENV, wrap: () => ({ file: 'no-such-program', args: [] }) });
    expect(r.results[0]).toMatchObject({ ok: false, status: 'missing' });
    expect(renderGateReport(r)).toContain('could not start');
  });
});

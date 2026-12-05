import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const CLI = path.join(__dirname, '..', 'change-cli.ts');
const run = (cwd: string, ...args: string[]) => spawnSync('npx', ['ts-node', CLI, ...args], { cwd, encoding: 'utf-8', env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_API_KEY: '' } });

describe('factory change (command line)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'change-cli-'));
  it('prints its usage and exits 2 for a command it does not know or a missing request', () => {
    for (const args of [['nonsense'], ['approve'], ['plan']]) {
      const r = run(dir, ...args);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage: change plan');
    }
  }, 120000);
  it('reports what is on disk for a run, and an unknown run', () => {
    const store = path.join(dir, 'workflows', 'change-x');
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'plan.json'), '{}');
    expect(run(dir, 'status', 'change-x').stdout).toContain('plan yes, approved no, built no, published no');
    const missing = run(dir, 'status', 'change-y');
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('no run change-y');
  }, 120000);
  it('will not build without a model credential (or a sandbox), and says which', () => {
    const store = path.join(dir, 'workflows', 'change-z');
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'worktree.json'), JSON.stringify({ dir, branch: 'factory/change-z', baseRef: 'origin/main' }));
    const r = run(dir, 'build', 'change-z');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no model credential: set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY|no sandbox, so no builder/);
  }, 120000);
});

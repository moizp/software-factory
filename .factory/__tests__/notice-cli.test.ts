import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const CLI = path.join(__dirname, '..', 'notice', 'cli.ts');

describe('npm run factory:board', () => {
  /** A fake gh with a board issue that has no comments, enough for `list`. */
  const env = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-cli-'));
    fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env bash
input="$(cat)"
case "$*" in
  *"issue list"*) echo '[{"number":7,"author":{"login":"agents"}}]' ;;
  *"issues/7/comments --paginate"*) ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
    return { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', RUN_ID: '4711' };
  };
  const run = (...args: string[]) => spawnSync('npx', ['ts-node', CLI, ...args], { encoding: 'utf-8', env: env() });

  it('lists an empty board', () => {
    const r = run('list');
    expect(r.stdout.trim()).toBe('Nobody is working.');
    expect(r.status).toBe(0);
  }, 120000);
  it('prints its usage and exits 2 for an unknown command, and 1 with a message for a bad argument', () => {
    const bad = run('dance');
    expect(bad.status).toBe(2);
    expect(bad.stdout).toContain('usage: board join|leave|list|say|inbox|sweep');
    const arg = run('join', '--lane', 'moon');
    expect(arg.status).toBe(1);
    expect(arg.stderr).toContain('--lane must be one of');
  }, 120000);
});

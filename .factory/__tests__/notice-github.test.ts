import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { githubBoardApi } from '../notice/github';

/** A fake `gh` that logs its calls and answers from files, so the real command lines are what is tested. */
function fakeGh(answers: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-gh-'));
  const log = path.join(dir, 'calls.log');
  const lines = Object.entries(answers).map(([pattern, body]) => `  *"${pattern}"*) ${body} ;;`).join('\n');
  fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env bash
# read all of stdin first, as the real gh does, so the caller's write never fails with EPIPE
input="$(cat)"
echo "gh $*" >> "${log}"
case "$*" in
${lines}
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  return { dir, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').trim().split('\n') : []) };
}

describe('the notice board over gh', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  const use = (g: { dir: string }) => { process.env.PATH = `${g.dir}:${saved.PATH}`; process.env.GITHUB_REPOSITORY = 'o/r'; delete process.env.NOTICE_LOCK; };

  it('finds the board issue by its label', () => {
    const g = fakeGh({ 'issue list': `echo '[{"number":7,"author":{"login":"agents"}}]'` });
    use(g);
    expect(githubBoardApi.boardIssue()).toEqual({ number: 7, author: 'agents' });
    expect(g.calls()).toEqual(['gh issue list --label agent:board --state open --limit 1 --json number,author']);
  });
  it('creates it the first time, with the label, and locks it to collaborators', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-gh-'));
    const flag = path.join(dir, 'created');
    const g = fakeGh({
      'issue list': `if [ -f "${flag}" ]; then echo '[{"number":8,"author":{"login":"agents"}}]'; else echo '[]'; fi`,
      'label create': 'true',
      'issue create': `touch "${flag}"; echo https://github.com/o/r/issues/8`,
      'issue lock': 'true'
    });
    use(g);
    expect(githubBoardApi.boardIssue()).toEqual({ number: 8, author: 'agents' });
    const calls = g.calls();
    expect(calls.some(c => c.startsWith('gh label create agent:board'))).toBe(true);
    expect(calls.find(c => c.startsWith('gh issue create'))).toContain('--title Agent notice board --label agent:board');
    expect(calls).toContain('gh issue lock 8');
  });
  it('still works when the issue cannot be locked, or locking is switched off', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-gh-'));
    const flag = path.join(dir, 'created');
    const g = fakeGh({
      'issue list': `if [ -f "${flag}" ]; then echo '[{"number":8,"author":{"login":"agents"}}]'; else echo '[]'; fi`,
      'label create': 'true', 'issue create': `touch "${flag}"; echo https://github.com/o/r/issues/8`, 'issue lock': 'echo forbidden >&2; exit 1'
    });
    use(g);
    expect(githubBoardApi.boardIssue().number).toBe(8);
    const h = fakeGh({ 'issue list': `echo '[]'`, 'label create': 'true', 'issue create': 'echo https://github.com/o/r/issues/9', 'issue lock': 'true' });
    use(h); process.env.NOTICE_LOCK = '0';
    githubBoardApi.boardIssue();
    expect(h.calls().some(c => c.startsWith('gh issue lock'))).toBe(false);
  });
  it('deletes a comment, and treats one that is already gone as deleted', () => {
    const g = fakeGh({ 'DELETE repos/o/r/issues/comments/5': 'true', 'DELETE repos/o/r/issues/comments/6': 'echo "gh: Not Found (HTTP 404)" >&2; exit 1', 'DELETE repos/o/r/issues/comments/7': 'echo "gh: Server Error (HTTP 500)" >&2; exit 1' });
    use(g);
    githubBoardApi.deleteComment(5);
    githubBoardApi.deleteComment(6);
    expect(() => githubBoardApi.deleteComment(7)).toThrow();
  });
  it('reads a branch\'s last commit, knows a branch that is gone, and gives no answer when GitHub gives none', () => {
    const g = fakeGh({
      'branches/feature%2Fa': `echo 2026-12-11T11:00:00Z`,
      'branches/feature%2Fgone': 'echo "gh: Branch not found (HTTP 404)" >&2; exit 1',
      'branches/feature%2Flimited': 'echo "gh: API rate limit exceeded (HTTP 403)" >&2; exit 1'
    });
    use(g);
    expect(githubBoardApi.branchFact('feature/a')).toEqual({ exists: true, lastCommit: new Date('2026-12-11T11:00:00Z') });
    expect(githubBoardApi.branchFact('feature/gone')).toEqual({ exists: false });
    expect(githubBoardApi.branchFact('feature/limited')).toBeUndefined();
  });
  it('lists the files a branch changes against the default branch, or says nothing when GitHub cannot', () => {
    const g = fakeGh({
      'compare/main...feature/a': `printf 'src/a.ts\\nsrc/b.ts\\n'`,
      'compare/main...feature/gone': 'echo "gh: Not Found (HTTP 404)" >&2; exit 1',
      'compare/develop...feature/a': `echo docs/x.md`
    });
    use(g);
    expect(githubBoardApi.branchFiles!('feature/a')).toEqual(['src/a.ts', 'src/b.ts']);
    expect(githubBoardApi.branchFiles!('feature/gone')).toBeUndefined();
    process.env.NOTICE_BASE = 'develop';
    expect(githubBoardApi.branchFiles!('feature/a')).toEqual(['docs/x.md']);
  });
  it('reads a pull request by number or by branch, and gives no answer for anything else', () => {
    const g = fakeGh({
      'pr view 1': `echo '{"state":"MERGED"}'`, 'pr view 2': `echo '{"state":"OPEN"}'`, 'pr view 3': `echo '{"state":"CLOSED"}'`, 'pr view 4': 'echo "no" >&2; exit 1',
      'pr list --head feature/a': `echo '[{"state":"MERGED"}]'`, 'pr list --head feature/none': `echo '[]'`
    });
    use(g);
    expect(githubBoardApi.prFact(1, undefined)).toEqual({ state: 'merged' });
    expect(githubBoardApi.prFact(2, 'x')).toEqual({ state: 'open' });
    expect(githubBoardApi.prFact(3, undefined)).toEqual({ state: 'closed' });
    expect(githubBoardApi.prFact(4, undefined)).toBeUndefined();
    expect(githubBoardApi.prFact(undefined, 'feature/a')).toEqual({ state: 'merged' });
    expect(githubBoardApi.prFact(undefined, 'feature/none')).toBeUndefined();
  });
  it('lists, posts, edits and rewrites with the same command lines the router uses, and checks a login\'s permission', () => {
    const g = fakeGh({
      'issues/7/comments --paginate': `echo '{"id":1,"body":"hello\\nworld","author":"agents"}'; echo '{"id":2,"body":"x","author":"dana"}'`,
      '-F body=@- --jq .id': 'echo 301',
      '-X PATCH repos/o/r/issues/comments/301': 'true',
      'issue edit 7 --body-file -': 'true',
      'collaborators/dana/permission': 'echo write',
      'collaborators/ghost/permission': 'echo "gh: Not Found (HTTP 404)" >&2; exit 1'
    });
    use(g);
    expect(githubBoardApi.listComments(7)).toEqual([{ id: 1, body: 'hello\nworld', author: 'agents' }, { id: 2, body: 'x', author: 'dana' }]);
    expect(githubBoardApi.postComment(7, 'body')).toBe(301);
    githubBoardApi.editComment(301, 'new');
    githubBoardApi.setBody(7, 'snapshot');
    expect(githubBoardApi.permission('dana')).toBe('write');
    expect(githubBoardApi.permission('ghost')).toBe('none');
    expect(g.calls()).toEqual([
      'gh api repos/o/r/issues/7/comments --paginate --jq .[] | {id, body, author: .user.login} | tojson',
      'gh api repos/o/r/issues/7/comments -F body=@- --jq .id', 'gh api -X PATCH repos/o/r/issues/comments/301 -F body=@-', 'gh issue edit 7 --body-file -',
      'gh api repos/o/r/collaborators/dana/permission --jq .permission', 'gh api repos/o/r/collaborators/ghost/permission --jq .permission'
    ]);
  });
  it('needs to know the repository', () => {
    process.env.PATH = saved.PATH; delete process.env.GITHUB_REPOSITORY;
    expect(() => githubBoardApi.deleteComment(1)).toThrow(/GITHUB_REPOSITORY is not set/);
  });
});

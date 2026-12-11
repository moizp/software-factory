import { execFileSync } from 'child_process';
import { BOARD_LABEL, GitFacts } from './board';
import { BoardApi } from './service';

/** The `gh` side of the notice board. Everything here touches the network, so it stays out of the pure modules and unit tests. */
function gh(args: string[], input?: string): string {
  return execFileSync('gh', args, { encoding: 'utf-8', input, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

const repo = (): string => {
  const r = process.env.GITHUB_REPOSITORY;
  if (!r) throw new Error('GITHUB_REPOSITORY is not set');
  return r;
};

const stderrOf = (e: unknown): string => String((e as { stderr?: Buffer | string }).stderr ?? (e as Error).message);

const INTRO = 'Who is working on what, so the agents and the people can see it. Each agent keeps one comment here, addressed by its run id. Written by the notice board commands; do not edit by hand.';

function readBoardIssue(): { number: number; author: string } | null {
  const found = JSON.parse(gh(['issue', 'list', '--label', BOARD_LABEL, '--state', 'open', '--limit', '1', '--json', 'number,author'])) as Array<{ number: number; author?: { login?: string } }>;
  return found.length ? { number: found[0].number, author: found[0].author?.login ?? '' } : null;
}

export const githubBoardApi: BoardApi = {
  boardIssue() {
    const found = readBoardIssue();
    if (found) return found;
    try { gh(['label', 'create', BOARD_LABEL, '--force', '--color', '5319E7']); } catch { /* exists */ }
    const url = gh(['issue', 'create', '--title', 'Agent notice board', '--label', BOARD_LABEL, '--body', INTRO]);
    const number = parseInt(url.split('/').pop() ?? '', 10);
    // Locked to collaborators, so a stranger cannot post a forged row or message. Best effort: the board also
    // ignores every comment whose author is not the board's author or someone with write access.
    if (process.env.NOTICE_LOCK !== '0') { try { gh(['issue', 'lock', String(number)]); } catch { /* not allowed here; the author check still holds */ } }
    return readBoardIssue() ?? { number, author: '' };
  },
  listComments(n) {
    const out = gh(['api', `repos/${repo()}/issues/${n}/comments`, '--paginate', '--jq', '.[] | {id, body, author: .user.login} | tojson']);
    return out.split('\n').filter(Boolean).map(l => JSON.parse(l) as { id: number; body: string; author: string });
  },
  postComment: (n, body) => parseInt(gh(['api', `repos/${repo()}/issues/${n}/comments`, '-F', 'body=@-', '--jq', '.id'], body), 10),
  editComment(id, body) { gh(['api', '-X', 'PATCH', `repos/${repo()}/issues/comments/${id}`, '-F', 'body=@-'], body); },
  deleteComment(id) {
    try { gh(['api', '-X', 'DELETE', `repos/${repo()}/issues/comments/${id}`]); } catch (e) { if (!/404|Not Found/i.test(stderrOf(e))) throw e; }
  },
  setBody(n, body) { gh(['issue', 'edit', String(n), '--body-file', '-'], body); },
  permission(login) {
    try { return gh(['api', `repos/${repo()}/collaborators/${encodeURIComponent(login)}/permission`, '--jq', '.permission']); } catch { return 'none'; }
  },
  branchFact(branch): GitFacts['branch'] | undefined {
    try {
      const date = gh(['api', `repos/${repo()}/branches/${encodeURIComponent(branch)}`, '--jq', '.commit.commit.committer.date']);
      const when = new Date(date);
      return { exists: true, ...(Number.isNaN(when.getTime()) ? {} : { lastCommit: when }) };
    } catch (e) {
      return /404|Not Found|Branch not found/i.test(stderrOf(e)) ? { exists: false } : undefined;
    }
  },
  branchFiles(branch): string[] | undefined {
    try {
      const out = gh(['api', `repos/${repo()}/compare/${process.env.NOTICE_BASE || 'main'}...${branch}`, '--jq', '.files[].filename']);
      return out.split('\n').filter(Boolean);
    } catch { return undefined; }
  },
  prFact(pr, branch): GitFacts['pr'] | undefined {
    try {
      const state = pr !== undefined
        ? (JSON.parse(gh(['pr', 'view', String(pr), '--json', 'state'])) as { state: string }).state
        : ((JSON.parse(gh(['pr', 'list', '--head', branch ?? '', '--state', 'all', '--limit', '1', '--json', 'state'])) as Array<{ state: string }>)[0]?.state);
      if (state === 'MERGED') return { state: 'merged' };
      if (state === 'CLOSED') return { state: 'closed' };
      if (state === 'OPEN') return { state: 'open' };
      return undefined;
    } catch { return undefined; }
  }
};

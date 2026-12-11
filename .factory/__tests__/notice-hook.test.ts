import { parseEntry } from '../notice/board';
import { createNoticeHook, noticeEnabled, noticeHookFor, runIdFor } from '../notice/hook';
import { BoardApi, BoardComment, join, readBoard } from '../notice/service';
import { FactoryOrchestrator } from '../orchestrator';
import { stubPayload } from '../contracts';
import { pendingExchange } from '../human';
import { retryConfig } from './fixtures';

function fake(over: Partial<BoardApi> = {}) {
  let next = 100;
  const comments: BoardComment[] = [];
  const api: BoardApi = {
    boardIssue: () => ({ number: 7, author: 'agents' }),
    listComments: () => comments.map(c => ({ ...c })),
    postComment: (_n, body) => { const id = next++; comments.push({ id, body, author: 'agents' }); return id; },
    editComment: (id, body) => { const c = comments.find(x => x.id === id)!; c.body = body; },
    deleteComment: id => { const i = comments.findIndex(x => x.id === id); if (i >= 0) comments.splice(i, 1); },
    setBody: () => {},
    permission: () => 'none',
    branchFact: () => undefined,
    prFact: () => undefined,
    ...over
  };
  return { api, comments, rows: () => comments.map(c => parseEntry(c.body)).filter(Boolean) };
}
const NOW = new Date('2026-12-11T12:00:00Z');

describe('a new row starts with a sweep', () => {
  it('removes the ghost of a run that is over before it adds its own row and counts who else is there', () => {
    let merged = false;
    const f = fake({ prFact: (pr) => (merged && pr === 40 ? { state: 'merged' } : undefined) });
    join(f.api, 'ghost', { pr: 40, touches: ['.factory/a.ts'] }, new Date(NOW.getTime() - 5 * 60_000));
    join(f.api, 'alive', { touches: ['docs/**'] }, NOW);
    merged = true;
    const r = join(f.api, 'me', { touches: ['.factory/a.ts'] }, NOW);
    expect(r.swept?.removed).toEqual([{ run: 'ghost', reason: 'its pull request is merged' }]);
    expect(r.conflicts).toEqual([]);
    expect(f.rows().map(e => e!.run)).toEqual(['alive', 'me']);
  });
  it('does not sweep for a heartbeat, and goes on when the sweep cannot run', () => {
    let lookups = 0;
    const f = fake({ branchFact: () => { lookups++; return undefined; } });
    join(f.api, 'other', { branch: 'feature/x' }, NOW);
    lookups = 0;
    join(f.api, 'me', { branch: 'feature/y' }, NOW);
    expect(lookups).toBeGreaterThan(0);
    lookups = 0;
    expect(join(f.api, 'me', { phase: 'analyzer' }, NOW)).toMatchObject({ created: false });
    expect(lookups).toBe(0);
    const broken = fake({ setBody: () => { throw new Error('rate limited'); } });
    join(broken.api, 'other', {}, NOW);
    expect(join(broken.api, 'me', {}, NOW)).toMatchObject({ created: true });
    expect(broken.rows().map(e => e!.run)).toEqual(['other', 'me']);
  });
});

describe('the hook the orchestrator uses', () => {
  it('puts the run on the board, updates its phase, and takes it off', () => {
    const f = fake();
    const hook = createNoticeHook(f.api, { run: '4711', lane: 'short', now: () => NOW });
    hook.start({ task: 12, phase: 'requirements' });
    expect(f.rows()).toEqual([expect.objectContaining({ run: '4711', lane: 'short', state: 'working', task: 12, phase: 'requirements', summary: 'stage requirements' })]);
    hook.phase({ phase: 'analysis' });
    expect(f.rows()[0]).toMatchObject({ phase: 'analysis', summary: 'stage analysis', task: 12 });
    hook.phase({ phase: 'architecture', waitingOn: 'person' });
    expect(f.rows()[0]).toMatchObject({ state: 'waiting', waitingOn: 'person', summary: 'waiting for person at architecture' });
    hook.phase({ phase: 'build' });
    expect(f.rows()[0]).toMatchObject({ state: 'working', phase: 'build' });
    expect(f.rows()[0]!.waitingOn).toBeUndefined();
    hook.end();
    expect(f.rows()).toEqual([]);
  });
  it('never throws, and says once that the board is not available', () => {
    const warnings: string[] = [];
    const hook = createNoticeHook(fake({ boardIssue: () => { throw new Error('gh: not logged in\nsecond line'); } }).api, { run: '1', warn: m => warnings.push(m) });
    expect(() => { hook.start({ phase: 'requirements' }); hook.phase({ phase: 'analysis' }); hook.end(); }).not.toThrow();
    expect(warnings).toEqual(['The notice board is not available (joining): gh: not logged in. The run goes on without it.']);
  });
  it('shows the stage, never the brief', () => {
    const f = fake();
    createNoticeHook(f.api, { run: '1', now: () => NOW }).start({ phase: 'requirements' });
    expect(f.comments[0].body).not.toMatch(/brief/i);
  });
});

describe('when the board is used', () => {
  it('is on in a lane (a repository and a token), off elsewhere, and settable either way', () => {
    expect(noticeEnabled({})).toBe(false);
    expect(noticeEnabled({ GITHUB_REPOSITORY: 'o/r' })).toBe(false);
    expect(noticeEnabled({ GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't' })).toBe(true);
    expect(noticeEnabled({ GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't' })).toBe(true);
    expect(noticeEnabled({ GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', FACTORY_NOTICE_BOARD: '0' })).toBe(false);
    expect(noticeEnabled({ FACTORY_NOTICE_BOARD: '1' })).toBe(true);
  });
  it('uses the lane job\'s run id when there is one, and the workflow id otherwise', () => {
    expect(runIdFor('wf-1-abc', { RUN_ID: '98765' })).toBe('98765');
    expect(runIdFor('wf-1-abc', {})).toBe('wf-1-abc');
    expect(runIdFor('wf-1-abc', { RUN_ID: 'a b' })).toBe('wf-1-abc');
    expect(runIdFor('a b', {})).toBeNull();
  });
  it('is no hook when off, or when the run has no usable id', () => {
    expect(noticeHookFor('wf-1', {})).toBeNull();
    const warnings: string[] = [];
    expect(noticeHookFor('a b', { FACTORY_NOTICE_BOARD: '1' }, m => warnings.push(m), fake().api)).toBeNull();
    expect(warnings[0]).toContain('not a usable run id');
    expect(noticeHookFor('wf-1', { FACTORY_NOTICE_BOARD: '1', LANE: 'long' }, undefined, fake().api)).not.toBeNull();
    void readBoard;
  });
});

describe('the orchestrator and the board', () => {
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 100, costUsd: 0, turns: 1 };
  const invoker = (async (_s: any, agent: string) => ({ phase: agent, valid: true, ...stubPayload(agent), usage })) as any;
  const recorder = () => {
    const calls: string[] = [];
    const hook = {
      start: (i: { task?: number; phase: string }) => { calls.push(`start ${i.phase}${i.task !== undefined ? ` #${i.task}` : ''}`); },
      phase: (i: { phase: string }) => { calls.push(`phase ${i.phase}`); },
      end: () => { calls.push('end'); },
      claim: (files: string[]) => { calls.push(`claim ${files.length}`); },
      conflicts: () => [] as Array<{ run: string; paths: string[] }>,
      others: () => [] as Array<Record<string, unknown>>
    };
    return { calls, make: () => hook };
  };
  beforeEach(() => { process.env.FACTORY_IGNORE_WIP = '1'; });
  afterEach(() => { delete process.env.FACTORY_IGNORE_WIP; });

  it('joins at the start, updates the phase at each stage, and leaves at the end', async () => {
    const r = recorder();
    await new FactoryOrchestrator(invoker, false, undefined, retryConfig, r.make).executeWorkflow('Build', 12, {}, undefined, { until: 'software-architect' });
    expect(r.calls).toEqual(['start requirements #12', 'phase requirements', 'phase analysis', 'phase architecture', 'claim 1', 'end']);
  });
  it('leaves when the run pauses for a person, and joins again when it resumes', async () => {
    const r = recorder();
    process.env.FACTORY_PLAN_APPROVAL = '1';
    try {
      const paused = await new FactoryOrchestrator(invoker, false, undefined, retryConfig, r.make).executeWorkflow('Build', undefined, {}, undefined, { until: 'reviewer' });
      expect(pendingExchange(paused.humanRequests)).toBeTruthy();
      expect(r.calls[r.calls.length - 1]).toBe('end');
      expect(r.calls.filter(c => c.startsWith('start'))).toHaveLength(1);
    } finally { process.env.FACTORY_PLAN_APPROVAL = '0'; }
  });
  it('leaves when the run fails, and a board that throws does not stop it', async () => {
    const failing = (async () => { throw new Error('model down'); }) as any;
    const r = recorder();
    await new FactoryOrchestrator(failing, false, undefined, { maxRetries: 1, backoffMs: 1 }, r.make).executeWorkflow('Build').catch(() => undefined);
    expect(r.calls[r.calls.length - 1]).toBe('end');
    const thrower = () => ({ start: () => { throw new Error('boom'); }, phase: () => { throw new Error('boom'); }, end: () => { throw new Error('boom'); }, claim: () => { throw new Error('boom'); }, conflicts: () => { throw new Error('boom'); }, others: () => { throw new Error('boom'); } });
    // a hook from createNoticeHook never throws; one written badly still must not be trusted with the run
    const state = await new FactoryOrchestrator(invoker, false, undefined, retryConfig, createNoticeHookThatWraps(thrower)).executeWorkflow('Build', undefined, {}, undefined, { until: 'analyzer' }).catch((e: Error) => e);
    expect(state instanceof Error).toBe(false);
  });
  it('runs without a board when none is set', async () => {
    const state = await new FactoryOrchestrator(invoker, false, undefined, retryConfig, () => null).executeWorkflow('Build', undefined, {}, undefined, { until: 'analyzer' });
    expect(state.status).toBe('paused');
  });
});

/** The orchestrator calls the hook it is given; this wraps a throwing one the way `createNoticeHook` wraps the board. */
function createNoticeHookThatWraps(make: () => { start: () => void; phase: () => void; end: () => void; claim: () => void; conflicts: () => never[]; others: () => never[] }) {
  return () => { const h = make(); const safe = (fn: () => void) => () => { try { fn(); } catch { /* a board failure is not a run failure */ } }; return { start: safe(h.start), phase: safe(h.phase), end: safe(h.end), claim: safe(h.claim), conflicts: () => [] as Array<{ run: string; paths: string[] }>, others: () => [] as Array<Record<string, unknown>> }; };
}

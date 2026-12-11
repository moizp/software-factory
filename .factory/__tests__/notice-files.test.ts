import { MAX_TOUCHES, NoticeEntry, compactTouches, parseEntry, touchPattern } from '../notice/board';
import { createNoticeHook } from '../notice/hook';
import { BoardApi, BoardComment, join, readBoard, sweep } from '../notice/service';
import { stubPayload } from '../contracts';
import { pendingExchange, recordAnswer } from '../human';
import { FactoryOrchestrator } from '../orchestrator';
import { planFiles, renderPlanSummary, stubPlan } from '../plan';
import { loadWorkflowState, saveWorkflowState } from '../state';
import { quietNotice, retryConfig } from './fixtures';

const NOW = new Date('2026-12-11T12:00:00Z');
const ago = (m: number): Date => new Date(NOW.getTime() - m * 60_000);

function fake(over: Partial<BoardApi> = {}) {
  let next = 100;
  const comments: BoardComment[] = [];
  const api: BoardApi = {
    boardIssue: () => ({ number: 7, author: 'agents' }),
    listComments: () => comments.map(c => ({ ...c })),
    postComment: (_n, body) => { const id = next++; comments.push({ id, body, author: 'agents' }); return id; },
    editComment: (id, body) => { const c = comments.find(x => x.id === id)!; c.body = body; },
    deleteComment: id => { const i = comments.findIndex(x => x.id === id); if (i >= 0) comments.splice(i, 1); },
    setBody: () => {}, permission: () => 'none', branchFact: () => undefined, prFact: () => undefined, ...over
  };
  return { api, comments, rows: (): NoticeEntry[] => comments.map(c => parseEntry(c.body)).filter((e): e is NoticeEntry => !!e) };
}

describe('the files a row says it touches', () => {
  it('are written as patterns a marker can carry, that still match the real names', () => {
    expect(touchPattern('src/routes/(app)/[id]/+page.svelte')).toBe('src/routes/*app*/*id*/+page.svelte');
    expect(touchPattern('./a b/c,d.ts')).toBe('a*b/c*d.ts');
    expect(touchPattern('src/**/x.ts')).toBe('src/**/x.ts');
    expect(touchPattern('docs/**')).toBe('docs/**');
    for (const empty of ['', '   ', '**', '///', '()']) expect(touchPattern(empty)).toBeNull();
  });
  it('are folded into folders when there are too many, and never lose an area', () => {
    const files = Array.from({ length: 60 }, (_, i) => `src/lib/part${i % 3}/file${i}.ts`).concat(['docs/a.md', 'README.md']);
    const out = compactTouches(files, 10);
    expect(out.length).toBeLessThanOrEqual(10);
    expect(out).toEqual(expect.arrayContaining(['docs/a.md', 'README.md']));
    expect(out.some(p => p.startsWith('src/lib/') && p.endsWith('/**'))).toBe(true);
    expect(compactTouches(files).length).toBeLessThanOrEqual(MAX_TOUCHES);
    expect(compactTouches(['a/b.ts', 'a/c.ts'])).toEqual(['a/b.ts', 'a/c.ts']);
  });
  it('drop a file a folder pattern already covers, and repeats', () => {
    expect(compactTouches(['a/b.ts', 'a/**', 'a/c/d.ts', 'a/b.ts', 'z.ts'])).toEqual(['a/**', 'z.ts']);
    expect(compactTouches([])).toEqual([]);
  });
});

describe('the sweep brings a row up to what git shows', () => {
  it('adds the files the branch really changes to the claim, and leaves the beat alone', () => {
    const f = fake({ branchFact: () => ({ exists: true, lastCommit: ago(2) }), branchFiles: () => ['src/a.ts', 'src/new.ts'] });
    join(f.api, 'me', { branch: 'feature/a', touches: ['src/a.ts', 'docs/**'] }, ago(10));
    const r = sweep(f.api, NOW);
    expect(r.touchesRefreshed).toBe(1);
    expect(f.rows()[0].touches).toEqual(['src/a.ts', 'docs/**', 'src/new.ts']);
    expect(f.rows()[0].beat).toEqual(ago(10));
    expect(f.rows()[0].summary).toBe('working');
    expect(sweep(f.api, NOW).touchesRefreshed).toBe(0);
  });
  it('shows an overlap that only git knows about', () => {
    const f = fake({ branchFact: () => ({ exists: true, lastCommit: ago(2) }), branchFiles: b => (b === 'feature/b' ? ['.factory/orchestrator.ts'] : []) });
    join(f.api, '1', { branch: 'feature/a', touches: ['.factory/orchestrator.ts'] }, ago(3));
    join(f.api, '2', { branch: 'feature/b', touches: ['docs/**'] }, ago(3));
    const r = sweep(f.api, NOW);
    expect(r.flags.map(x => x.kind)).toEqual(['overlap']);
    expect(r.flags[0].message).toContain('1 and 2 both touch .factory/orchestrator.ts');
  });
  it('does not rewrite a row that is going, or one whose branch GitHub could not read, and survives an edit that fails', () => {
    const gone = fake({ branchFact: () => ({ exists: true, lastCommit: ago(500) }), branchFiles: () => ['src/new.ts'] });
    join(gone.api, 'old', { branch: 'b' }, ago(120));
    expect(sweep(gone.api, NOW)).toMatchObject({ touchesRefreshed: 0 });
    expect(gone.rows()).toEqual([]);
    const unknown = fake({ branchFact: () => ({ exists: true, lastCommit: ago(1) }), branchFiles: () => undefined });
    join(unknown.api, 'me', { branch: 'b', touches: ['a.ts'] }, ago(1));
    expect(sweep(unknown.api, NOW).touchesRefreshed).toBe(0);
    expect(unknown.rows()[0].touches).toEqual(['a.ts']);
    let fail = false;
    const flaky = fake({ branchFact: () => ({ exists: true, lastCommit: ago(1) }), branchFiles: () => ['x.ts'] });
    join(flaky.api, 'me', { branch: 'b' }, ago(1));
    const edit = flaky.api.editComment;
    flaky.api.editComment = (id, body) => { if (fail) throw new Error('rate limited'); edit(id, body); };
    fail = true;
    expect(sweep(flaky.api, NOW)).toMatchObject({ touchesRefreshed: 0, live: 1 });
  });
  it('is not asked for files when the branch is not on the remote', () => {
    let asked = 0;
    const f = fake({ branchFact: () => ({ exists: false }), branchFiles: () => { asked++; return []; } });
    join(f.api, 'me', { branch: 'b' }, ago(1));
    sweep(f.api, NOW);
    expect(asked).toBe(0);
  });
});

describe('the hook with files', () => {
  it('claims the plan\'s files, tells who else is on them, and lists the other runs', () => {
    const f = fake();
    join(f.api, 'other', { task: 5, touches: ['.factory/**'], summary: 'stage build' }, NOW);
    const hook = createNoticeHook(f.api, { run: 'me', now: () => NOW });
    hook.start({ phase: 'architecture' });
    hook.claim(['.factory/orchestrator.ts', 'docs/a.md']);
    expect(f.rows().find(r => r.run === 'me')!.touches).toEqual(['.factory/orchestrator.ts', 'docs/a.md']);
    expect(hook.conflicts(['.factory/orchestrator.ts', 'README.md'])).toEqual([{ run: 'other', paths: ['.factory/orchestrator.ts / .factory/**'] }]);
    expect(hook.conflicts(['README.md'])).toEqual([]);
    expect(hook.others()).toEqual([expect.objectContaining({ run: 'other', task: 5, touches: ['.factory/**'], doing: 'stage build' })]);
    expect(hook.others().some(o => o.run === 'me')).toBe(false);
  });
  it('gives nothing, and does not throw, when the board cannot be read', () => {
    const hook = createNoticeHook(fake({ boardIssue: () => { throw new Error('down'); } }).api, { run: 'me' });
    expect(hook.conflicts(['a'])).toEqual([]);
    expect(hook.others()).toEqual([]);
    expect(() => hook.claim(['a'])).not.toThrow();
  });
});

describe('the plan the approver reads', () => {
  const plan = { ...stubPlan(), phases: [{ ...stubPlan().phases[0], files: ['src/a.ts', 'src/a.test.ts'] }, { ...stubPlan().phases[0], name: 'Two', files: ['src/a.ts', 'src/b.ts'] }] };
  it('lists every file once', () => { expect(planFiles(plan)).toEqual(['src/a.ts', 'src/a.test.ts', 'src/b.ts']); });
  it('says who else is on its files, or that nobody is, or nothing when the board was not consulted', () => {
    expect(renderPlanSummary(plan, 6000, undefined, undefined, [{ run: '4712', paths: ['src/a.ts', 'src/b.ts', 'x', 'y'] }])).toContain('Other runs on these files: run 4712 (src/a.ts, src/b.ts, x, ...). Agree who goes first');
    expect(renderPlanSummary(plan, 6000, undefined, undefined, [])).toContain('Other runs on these files: none on the notice board');
    expect(renderPlanSummary(plan)).not.toContain('Other runs');
  });
});

describe('the orchestrator and the files', () => {
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 100, costUsd: 0, turns: 1 };
  const saved = { ...process.env };
  beforeEach(() => { Object.assign(process.env, { FACTORY_IGNORE_WIP: '1', FACTORY_PLAN_APPROVAL: '1' }); });
  afterEach(() => { process.env = { ...saved }; });
  const setup = (others: Array<Record<string, unknown>>, conflicts: Array<{ run: string; paths: string[] }>) => {
    const events: string[] = [];
    const inputs: Record<string, Record<string, unknown>> = {};
    const invoker = (async (_s: any, agent: string, input: Record<string, unknown>) => { inputs[agent] = input; return { phase: agent, valid: true, ...stubPayload(agent), usage }; }) as any;
    const hook = { start: () => {}, phase: () => {}, end: () => {}, claim: (f: string[]) => { events.push(`claim ${f.join(',')}`); }, conflicts: (f: string[]) => { events.push(`conflicts ${f.join(',')}`); return conflicts; }, others: () => others };
    return { events, inputs, make: () => new FactoryOrchestrator(invoker, false, undefined, retryConfig, () => quietNotice(hook)) };
  };

  it('shows the approver the overlap, claims the files only once the plan is approved, and tells the architect about the others', async () => {
    const t = setup([{ run: '4712', touches: ['src/server.ts'], doing: 'stage build' }], [{ run: '4712', paths: ['src/server.ts'] }]);
    const paused = await t.make().executeWorkflow('Build', undefined, {}, undefined, { until: 'reviewer' });
    expect(pendingExchange(paused.humanRequests)!.request.context).toContain('Other runs on these files: run 4712 (src/server.ts)');
    expect(t.events).toEqual(['conflicts src/server.ts']);
    expect(t.inputs['software-architect'].noticeBoard).toEqual([{ run: '4712', touches: ['src/server.ts'], doing: 'stage build' }]);
    expect(t.inputs['backend-engineer']).toBeUndefined();
    saveWorkflowState({ ...paused, humanRequests: recordAnswer(paused.humanRequests, 'approve', 'dana') ?? paused.humanRequests });
    await t.make().executeWorkflow(paused.issueBrief, undefined, {}, loadWorkflowState(paused.id)!, { until: 'software-architect' });
    expect(t.events).toEqual(['conflicts src/server.ts', 'claim src/server.ts']);
  });
  it('claims straight away when approval is off, and leaves the architect\'s input alone when nobody else is working', async () => {
    process.env.FACTORY_PLAN_APPROVAL = '0';
    const t = setup([], []);
    await t.make().executeWorkflow('Build', undefined, {}, undefined, { until: 'software-architect' });
    expect(t.events).toEqual(['claim src/server.ts']);
    expect(t.inputs['software-architect']).not.toHaveProperty('noticeBoard');
    expect(t.inputs['product-manager']).not.toHaveProperty('noticeBoard');
  });
  it('shows the approver nothing about other runs when there is no board', async () => {
    const inputs: string[] = [];
    const invoker = (async (_s: any, agent: string) => { inputs.push(agent); return { phase: agent, valid: true, ...stubPayload(agent), usage }; }) as any;
    const paused = await new FactoryOrchestrator(invoker, false, undefined, retryConfig, () => null).executeWorkflow('Build', undefined, {}, undefined, { until: 'reviewer' });
    expect(pendingExchange(paused.humanRequests)!.request.context).not.toContain('Other runs');
  });
});

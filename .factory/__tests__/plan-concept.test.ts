import { stubConcept } from '../concept';
import { stubPayload, validateContract } from '../contracts';
import { FactoryOrchestrator } from '../orchestrator';
import { parsePlan, renderPlanSummary, stubPlan } from '../plan';
import { pendingExchange } from '../human';
import { retryConfig } from './fixtures';

const phase = (over: Record<string, unknown> = {}) => ({
  name: 'Pay', goal: 'A customer can pay', files: ['src/pay.ts', 'src/pay.test.ts'], automated_checks: ['npm test'], manual_checks: [], ...over
});
const plan = (...phases: unknown[]) => ({ ...stubPlan(), phases });
const parsed = (raw: unknown, opts = {}) => { const r = parsePlan(raw, opts); if (!r.ok) throw new Error(r.error); return r.plan; };
const error = (raw: unknown, opts = {}): string => { const r = parsePlan(raw, opts); if (r.ok) throw new Error('accepted'); return r.error; };
const IDS = ['D1', 'D2'];

describe('a plan cut from the design concept', () => {
  it('keeps the behaviours a phase realizes, once each', () => {
    const p = parsed(plan(phase({ realizes: [' D1 ', 'D2', 'D1'] })), { conceptIds: IDS });
    expect(p.phases[0].realizes).toEqual(['D1', 'D2']);
    expect(parsed(plan(phase())).phases[0].realizes).toBeUndefined();
  });
  it('refuses a behaviour the concept does not have, and a wrong shape', () => {
    expect(error(plan(phase({ realizes: ['D3'] })), { conceptIds: IDS })).toContain('phases[0].realizes names D3, which is not in the design concept (D1, D2)');
    expect(error(plan(phase({ realizes: 'D1' })))).toContain('realizes must be a list');
    expect(error(plan(phase({ realizes: [1] })))).toContain('realizes must be a list');
  });
  it('refuses a plan in which no phase cites the concept', () => {
    expect(error(plan(phase(), phase({ name: 'More' })), { conceptIds: IDS })).toContain('no phase says which of the design concept\'s behaviours it realizes (D1, D2)');
    expect(parsed(plan(phase({ realizes: ['D1'] }), phase({ name: 'Groundwork' })), { conceptIds: IDS }).phases).toHaveLength(2);
  });
  it('asks for nothing when there is no concept, or the concept has no behaviours to cite', () => {
    expect(parsed(plan(phase())).phases).toHaveLength(1);
    expect(parsed(plan(phase()), { conceptIds: [] }).phases).toHaveLength(1);
  });
  it('tells the approver what each phase realizes and which behaviours nothing realizes', () => {
    const p = parsed(plan(phase({ realizes: ['D1'] }), phase({ name: 'Groundwork' })), { conceptIds: IDS });
    const text = renderPlanSummary(p, 6000, undefined, IDS);
    expect(text).toContain('   - Realizes: D1');
    expect(text).toContain('   - Realizes: no behaviour of the design concept directly');
    expect(text).toContain('Design concept: not realized by this plan: D2');
    const all = renderPlanSummary(parsed(plan(phase({ realizes: ['D1', 'D2'] })), { conceptIds: IDS }), 6000, undefined, IDS);
    expect(all).toContain('Design concept: every behaviour is realized by some phase');
    expect(renderPlanSummary(p)).not.toContain('Design concept');
  });
  it('is in the architect\'s contract check', () => {
    const reply = (realizes?: string[]) => ({ phase: 'software-architect', valid: true, ...stubPayload('software-architect'), implementation_plan: plan(phase(realizes ? { realizes } : {})) });
    expect(validateContract(reply(['D1']), 'software-architect', { conceptIds: IDS })).toEqual([]);
    expect(validateContract(reply(), 'software-architect', { conceptIds: IDS })[0]).toContain('no phase says which');
    expect(validateContract(reply(), 'software-architect')).toEqual([]);
    expect(validateContract({ phase: 'software-architect', valid: true, ...stubPayload('software-architect') }, 'software-architect', { conceptIds: ['D1'] })).toEqual([]);
  });
});

describe('a run in which the plan cites the concept', () => {
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 100, costUsd: 0, turns: 1 };
  const saved = { ...process.env };
  beforeEach(() => { Object.assign(process.env, { FACTORY_IGNORE_WIP: '1', FACTORY_ALIGNMENT: '1', FACTORY_CONCEPT_APPROVAL: '0', FACTORY_PLAN_APPROVAL: '1' }); });
  afterEach(() => { process.env = { ...saved }; });

  const concept = () => ({ ...stubConcept(), behaviours: [
    { id: 'D1', what: 'A customer opens an invoice from a link and pays it', serves: [] },
    { id: 'D2', what: 'A customer gets a receipt by email', serves: [] }
  ] });
  const invoker = (planOf: (n: number) => unknown) => {
    const calls: Array<{ agent: string; input: Record<string, any> }> = [];
    const fn = (async (_s: any, agent: string, input: Record<string, unknown>) => {
      calls.push({ agent, input });
      const n = calls.filter(c => c.agent === agent).length;
      if (agent === 'alignment') return { phase: agent, valid: true, usage, design_concept: concept() };
      if (agent === 'software-architect') return { phase: agent, valid: true, ...stubPayload(agent), implementation_plan: planOf(n), usage };
      return { phase: agent, valid: true, ...stubPayload(agent), usage };
    }) as any;
    return { fn, of: (a: string) => calls.filter(c => c.agent === a) };
  };
  const run = (inv: any, prior?: any) => new FactoryOrchestrator(inv, false, undefined, retryConfig).executeWorkflow('Build an invoicing app', 1, prior?.config ?? {}, prior, { until: 'software-architect' });

  it('asks the approver about the plan with what each phase realizes, and what nothing does', async () => {
    const inv = invoker(() => plan(phase({ realizes: ['D1'] })));
    const paused = await run(inv.fn);
    expect(paused.status).toBe('paused');
    const q = pendingExchange(paused.humanRequests)!;
    expect(q.request.intent).toBe('approve-plan');
    expect(q.request.context).toContain('Realizes: D1');
    expect(q.request.context).toContain('Design concept: not realized by this plan: D2');
  });
  it('sends back a plan that does not cite the concept, with what was wrong, before a person sees it', async () => {
    const inv = invoker(n => (n === 1 ? plan(phase()) : plan(phase({ realizes: ['D1', 'D2'] }))));
    const paused = await run(inv.fn);
    expect(inv.of('software-architect')).toHaveLength(2);
    expect(JSON.stringify(inv.of('software-architect')[1].input.repair)).toContain('no phase says which of the design concept');
    expect(pendingExchange(paused.humanRequests)!.request.context).toContain('every behaviour is realized by some phase');
  });
  it('does not ask for it when the alignment stage did not run', async () => {
    process.env.FACTORY_ALIGNMENT = '0';
    const inv = invoker(() => plan(phase()));
    await run(inv.fn);
    expect(inv.of('software-architect')).toHaveLength(1);
  });
});

import { CONCEPT_INTENT, conceptReview, consumeConceptChanges, parseConcept, renderConceptSummary, stubConcept } from '../concept';
import { stubPayload, validateContract } from '../contracts';
import { pendingExchange, questionLimit, recordAnswer } from '../human';
import { FactoryOrchestrator } from '../orchestrator';
import { AGENT_CONTRACTS, STAGES } from '../pipeline';
import { loadWorkflowState, saveWorkflowState } from '../state';
import { retryConfig } from './fixtures';

const concept = (over: Record<string, unknown> = {}) => ({ ...stubConcept(), ...over });
const ok = (raw: unknown, opts = {}) => { const r = parseConcept(raw, opts); if (!r.ok) throw new Error(r.error); return r.concept; };
const bad = (raw: unknown, opts = {}): string => { const r = parseConcept(raw, opts); if (r.ok) throw new Error('accepted'); return r.error; };

describe('the design concept', () => {
  it('accepts a complete concept and cleans it up', () => {
    const c = ok(concept({ purpose: '  People can pay without asking us  ', terms: [{ term: 'Payment link', means: 'The address a customer opens', avoid: ' pay URL ' }] }));
    expect(c.purpose).toBe('People can pay without asking us');
    expect(c.terms[0]).toEqual({ term: 'Payment link', means: 'The address a customer opens', avoid: 'pay URL' });
    expect(c.behaviours[0]).toEqual({ id: 'D1', what: expect.any(String), serves: [] });
  });
  it('needs a purpose, a user, a behaviour and a part, and the lists that say "none"', () => {
    expect(bad(concept({ purpose: 'short' }))).toContain('design_concept.purpose');
    expect(bad(concept({ users: [] }))).toContain('design_concept.users must have at least 1 entry');
    expect(bad(concept({ behaviours: [] }))).toContain('behaviours must have at least 1 entry');
    expect(bad(concept({ parts: [] }))).toContain('parts must have at least 1 entry');
    for (const key of ['terms', 'rejected', 'risks', 'assumed_changes', 'open_questions']) expect(bad({ ...stubConcept(), [key]: undefined })).toContain(`design_concept.${key} must be a list`);
    expect(bad('x')).toContain('must be an object');
  });
  it('gives each behaviour its own id, D1, D2 ...', () => {
    const b = (id: string) => ({ id, what: 'Something the design delivers', serves: [] });
    expect(bad(concept({ behaviours: [b('X1')] }))).toContain('must look like D1');
    expect(bad(concept({ behaviours: [b('D1'), b('D1')] }))).toContain('D1 is used twice');
    expect(ok(concept({ behaviours: [b('D1'), b('D2')] })).behaviours.map(x => x.id)).toEqual(['D1', 'D2']);
  });
  it('names only behaviour changes the mission has', () => {
    const serving = (serves: unknown) => concept({ behaviours: [{ id: 'D1', what: 'A customer pays', serves }] });
    expect(ok(serving(['BC1']), { missionIds: ['BC1', 'BC2'] }).behaviours[0].serves).toEqual(['BC1']);
    expect(bad(serving(['BC9']), { missionIds: ['BC1', 'BC2'] })).toContain('BC9, which is not in the mission (BC1, BC2)');
    expect(bad(serving('BC1'))).toContain('serves must be a list');
    expect(ok(serving(['BC9'])).behaviours[0].serves).toEqual(['BC9']);
  });
  it('is one page: short lists, short texts', () => {
    const many = Array.from({ length: 13 }, () => ({ option: 'An option', why: 'A reason' }));
    expect(bad(concept({ rejected: many }))).toContain('more than 12 entries');
    expect(bad(concept({ risks: ['x'.repeat(301)] }))).toContain('design_concept.risks[0]');
    expect(bad(concept({ users: [{ who: 'A customer', today: 'b'.repeat(400), instead: 'Pays online' }] }))).toContain('users[0].today');
  });
  it('is read by a person as one page', () => {
    const text = renderConceptSummary(ok(concept({ assumed_changes: [{ change: 'Support stops emailing copies', affects: 'Support team' }], open_questions: [{ question: 'Which processor?', owner: 'Finance' }] })));
    expect(text).toContain('Purpose: People can see and pay their invoices');
    expect(text).toContain('- D1 A customer opens an invoice from a link and pays it');
    expect(text).toContain('Rejected: Customer accounts (A link is enough for the first release)');
    expect(text).toContain('Assumed changes to how people work: Support stops emailing copies (affects Support team)');
    expect(text).toContain('Still open: Which processor? (Finance)');
    expect(renderConceptSummary(ok(concept()), 200)).toMatch(/\(The rest of the concept is in the workflow state\.\)$/);
  });
});

describe('where the confirmation stands', () => {
  const ex = (answer?: string, consumed = false) => ({ phase: 'alignment', request: { intent: CONCEPT_INTENT }, ...(answer ? { answer: { value: answer } } : {}), ...(consumed ? { consumed } : {}) });
  it('follows the newest concept question', () => {
    expect(conceptReview(undefined)).toBe('none');
    expect(conceptReview([{ phase: 'alignment', request: { intent: 'clarify' } }])).toBe('none');
    expect(conceptReview([ex()])).toBe('pending');
    expect(conceptReview([ex('approve')])).toBe('approved');
    expect(conceptReview([ex('make it smaller')])).toBe('changes');
    expect(conceptReview([ex('make it smaller', true)])).toBe('none');
    expect(conceptReview([ex('make it smaller', true), ex()])).toBe('pending');
  });
  it('marks only the newest concept question as acted on', () => {
    const out = consumeConceptChanges([ex('first'), { phase: 'alignment', request: { intent: 'clarify' } }, ex('second')])!;
    expect(out.map(e => !!e.consumed)).toEqual([false, false, true]);
  });
});

describe('the alignment agent in the pipeline', () => {
  it('comes after the analysis and before the architect, with the inputs its contract names', () => {
    const order = STAGES.flatMap(s => s.agents as string[]);
    expect(order.indexOf('analyzer')).toBeLessThan(order.indexOf('alignment'));
    expect(order.indexOf('alignment')).toBeLessThan(order.indexOf('software-architect'));
    expect(AGENT_CONTRACTS['software-architect'].inputs).toContain('designConcept');
    expect(AGENT_CONTRACTS['alignment'].inputs).not.toContain('designConcept');
    expect(AGENT_CONTRACTS['backend-engineer'].inputs as readonly string[]).not.toContain('designConcept');
  });
  it('has its own question limit', () => {
    expect(questionLimit('alignment')).toBe(8);
    expect(questionLimit('analyzer')).toBe(3);
  });
  it('must return a concept that parses', () => {
    expect(validateContract({ phase: 'alignment', valid: true, ...stubPayload('alignment') }, 'alignment')).toEqual([]);
    expect(validateContract({ phase: 'alignment', valid: true, design_concept: { purpose: 'x' } }, 'alignment')[0]).toContain('design_concept.purpose');
    expect(validateContract({ phase: 'alignment', valid: true }, 'alignment').join()).toContain('design_concept');
  });
});

describe('a run with the alignment stage', () => {
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 100, costUsd: 0, turns: 1 };
  const saved = { ...process.env };
  beforeEach(() => { Object.assign(process.env, { FACTORY_IGNORE_WIP: '1', FACTORY_ALIGNMENT: '1', FACTORY_CONCEPT_APPROVAL: '1' }); });
  afterEach(() => { process.env = { ...saved }; });

  /** An invoker that records its calls and, for alignment, asks `questions` questions before returning the concept. */
  const invoker = (questions = 0, conceptOf: (n: number) => unknown = () => stubConcept()) => {
    const calls: Array<{ agent: string; input: Record<string, any> }> = [];
    const fn = (async (_s: any, agent: string, input: Record<string, unknown>) => {
      calls.push({ agent, input });
      if (agent === 'alignment') {
        const asked = ((input.humanAnswers as any[]) ?? []).filter(a => /^Question/.test(a.question)).length;
        if (asked < questions) return { phase: agent, valid: false, needs_human: { intent: 'clarify', question: `Question ${asked + 1}: who is this for?`, urgency: 'low', format: 'free_text' }, usage };
        return { phase: agent, valid: true, usage, design_concept: conceptOf(calls.filter(c => c.agent === 'alignment').length) };
      }
      return { phase: agent, valid: true, ...stubPayload(agent), usage };
    }) as any;
    return { fn, calls, of: (a: string) => calls.filter(c => c.agent === a) };
  };
  const run = (inv: any, prior?: any) => new FactoryOrchestrator(inv, false, undefined, retryConfig).executeWorkflow('Build an invoicing app', 1, prior?.config ?? {}, prior, { until: 'software-architect' });
  const answer = async (paused: any, value: string, inv: any) => {
    saveWorkflowState({ ...paused, humanRequests: recordAnswer(paused.humanRequests, value, 'test') ?? paused.humanRequests });
    return run(inv, loadWorkflowState(paused.id)!);
  };

  it('asks a person to confirm the concept before the architect starts, then hands it over', async () => {
    const inv = invoker();
    const paused = await run(inv.fn);
    expect(paused.status).toBe('paused');
    const waiting = pendingExchange(paused.humanRequests)!;
    expect(waiting.request.intent).toBe(CONCEPT_INTENT);
    expect(waiting.request.context).toContain('Purpose: People can see and pay');
    expect(inv.of('software-architect')).toHaveLength(0);
    expect(inv.of('alignment')[0].input).toHaveProperty('brief');
    expect(inv.calls.map(c => c.agent)).toEqual(['product-manager', 'analyzer', 'alignment']);

    const resumed = await answer(paused, 'approve', inv.fn);
    expect(resumed.notes.join('\n')).toContain('Stopped after software-architect');
    const architect = inv.of('software-architect');
    expect(architect).toHaveLength(1);
    expect(architect[0].input.designConcept).toEqual(stubConcept());
    expect(inv.of('alignment')).toHaveLength(1);
    expect(Object.keys(architect[0].input)).not.toContain('humanAnswers');
  });
  it('runs the alignment agent again with what the person wants changed, and asks again', async () => {
    const inv = invoker(0, n => concept({ purpose: n === 1 ? 'People can pay invoices on their own' : 'People can pay invoices on their own, in any currency' }));
    const first = await run(inv.fn);
    const second = await answer(first, 'Add other currencies', inv.fn);
    expect(second.status).toBe('paused');
    expect(inv.of('alignment')).toHaveLength(2);
    expect(inv.of('alignment')[1].input.humanAnswers).toEqual([{ question: expect.stringContaining('Is this the design we are building'), answer: 'Add other currencies' }]);
    expect(inv.of('software-architect')).toHaveLength(0);
    const waiting = pendingExchange(second.humanRequests)!;
    expect(waiting.request.context).toContain('in any currency');
    await answer(second, 'approve', inv.fn);
    expect(inv.of('software-architect')[0].input.designConcept.purpose).toContain('in any currency');
  });
  it('may ask more than three questions before it gives the concept', async () => {
    const inv = invoker(5);
    let state: any = await run(inv.fn);
    for (let i = 1; i <= 5; i++) {
      expect(state.status).toBe('paused');
      expect(pendingExchange(state.humanRequests)!.request.question).toBe(`Question ${i}: who is this for?`);
      state = await answer(state, `answer ${i}`, inv.fn);
    }
    expect(pendingExchange(state.humanRequests)!.request.intent).toBe(CONCEPT_INTENT);
    expect(inv.of('alignment')).toHaveLength(6);
  });
  it('stops an alignment agent that keeps asking, at its own limit of eight', async () => {
    const inv = invoker(99);
    let state: any = await run(inv.fn);
    for (let i = 1; i <= 8; i++) state = await answer(state, `answer ${i}`, inv.fn);
    expect(state.status).toBe('failed');
    expect(state.notes.join('\n')).toContain('kept asking for help and was stopped after 8 questions');
    expect(inv.of('alignment')).toHaveLength(9);
  });
  it('can be switched off, and the architect then designs without a concept', async () => {
    process.env.FACTORY_ALIGNMENT = '0';
    const inv = invoker();
    const state = await run(inv.fn);
    expect(inv.of('alignment')).toHaveLength(0);
    expect(state.status).toBe('paused');
    expect(state.notes.join('\n')).toContain('Alignment stage skipped');
    expect(inv.of('software-architect')[0].input).not.toHaveProperty('designConcept');
    delete process.env.FACTORY_ALIGNMENT;
    const viaConfig = invoker();
    await new FactoryOrchestrator(viaConfig.fn, false, undefined, retryConfig).executeWorkflow('Build', 1, { alignment: false }, undefined, { until: 'software-architect' });
    expect(viaConfig.of('alignment')).toHaveLength(0);
  });
  it('can run without the confirmation', async () => {
    process.env.FACTORY_CONCEPT_APPROVAL = '0';
    const inv = invoker();
    await run(inv.fn);
    expect(inv.of('alignment')).toHaveLength(1);
    expect(inv.of('software-architect')[0].input.designConcept).toEqual(stubConcept());
  });
  it('sends back a concept that does not parse, with what was wrong, before a person sees it', async () => {
    const inv = invoker(0, n => (n === 1 ? { purpose: 'too short' } : stubConcept()));
    const paused = await run(inv.fn);
    expect(paused.status).toBe('paused');
    expect(inv.of('alignment')).toHaveLength(2);
    expect(JSON.stringify(inv.of('alignment')[1].input.repair)).toContain('design_concept.purpose');
  });
});

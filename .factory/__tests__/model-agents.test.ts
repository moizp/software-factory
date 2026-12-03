import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { validateContract } from '../contracts';
import { parseLanguage } from '../language';
import { invariantTestProblems, modelCheck, parseModel, touchedByPlan } from '../model';
import type { Model } from '../model';
import { FactoryOrchestrator } from '../orchestrator';
import { parsePlan, renderPlanSummary, stubPlan } from '../plan';
import { conformingInvoker } from '../verify/mock-agent';
import { retryConfig } from './fixtures';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'model-agents-'));

const GLOSSARY = `# Glossary

Status: current
Last verified: 2026-12-02
Sources: interviews

The words.

## Terms

| Term | Means | Avoid | Not to be confused with |
|---|---|---|---|
| Invoice | A request for payment that we send to a customer | bill, tab | Receipt |
| Customer | A business that pays us for the product | client, account | User |
| Line | One charged item on an Invoice | row, entry | Invoice |

## Model

### Entities

| Entity | Key fields | Relations |
|---|---|---|
| Customer | name | has many Invoice |
| Invoice | number, total | belongs to one Customer; has many Line |
| Line | description, amount | belongs to one Invoice |

### States

| Entity | States | Moves |
|---|---|---|
| Invoice | draft, sent, paid | draft > sent; sent > paid |

### Invariants

- I1: A sent Invoice's total never changes.
- I2: The total of an Invoice is the sum of its Line amounts.

### Constraints

- C1: Only staff of a Customer may void that Customer's Invoice.
`;

const model = (): Model => {
  const l = parseLanguage(GLOSSARY);
  if (!l.ok) throw new Error(l.errors.join('; '));
  const m = parseModel(GLOSSARY, l.terms);
  if (!m.ok) throw new Error(m.errors.join('; '));
  return m.model;
};

const planWith = (phase: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const p = stubPlan();
  return { ...p, phases: [{ ...p.phases[0], ...phase }], ...extra };
};

describe('plans against the domain model', () => {
  it('without a model the lists are optional, and checked for shape when given', () => {
    expect(parsePlan(stubPlan()).ok).toBe(true);
    expect(parsePlan(planWith({ entities: ['Anything'] })).ok).toBe(true);
    const bad = parsePlan(planWith({ entities: 'Invoice' }));
    expect(bad.ok ? '' : bad.error).toContain('entities must be a list');
  });

  it('with a model each phase must say what it touches, [] for groundwork', () => {
    const missing = parsePlan(stubPlan(), { model: model() });
    expect(missing.ok ? '' : missing.error).toContain('entities is missing');
    const noInv = parsePlan(planWith({ entities: [] }), { model: model() });
    expect(noInv.ok ? '' : noInv.error).toContain('invariants is missing');
    expect(parsePlan(planWith({ entities: [], invariants: [] }), { model: model() }).ok).toBe(true);
  });

  it('names must exist in the model, and are written as the model writes them', () => {
    const ok = parsePlan(planWith({ entities: ['invoices', 'LINE'], invariants: ['i1'], constraints: ['c1'] }), { model: model() });
    if (!ok.ok) throw new Error(ok.error);
    expect(ok.plan.phases[0]).toMatchObject({ entities: ['Invoice', 'Line'], invariants: ['I1'], constraints: ['C1'] });
    const entity = parsePlan(planWith({ entities: ['Receipt'], invariants: [] }), { model: model() });
    expect(entity.ok ? '' : entity.error).toMatch(/names "Receipt", which is not an entity in the domain model \(Customer, Invoice, Line\).*model_changes/);
    const inv = parsePlan(planWith({ entities: ['Invoice'], invariants: ['I9'] }), { model: model() });
    expect(inv.ok ? '' : inv.error).toContain('"I9", which is not an invariant in the domain model');
    const con = parsePlan(planWith({ entities: [], invariants: [], constraints: ['C9'] }), { model: model() });
    expect(con.ok ? '' : con.error).toContain('"C9", which is not a constraint');
  });

  it('something the plan proposes under model_changes may be named; the plan does not change the model', () => {
    const raw = planWith({ entities: ['Receipt'], invariants: [] }, { model_changes: [{ kind: 'entity', name: 'Receipt', why: 'A paid Invoice needs a record of payment' }] });
    const r = parsePlan(raw, { model: model() });
    if (!r.ok) throw new Error(r.error);
    expect(r.plan.model_changes).toHaveLength(1);
    expect(touchedByPlan(r.plan).entities).toEqual(['Receipt']);
    const bad = parsePlan(planWith({}, { model_changes: [{ kind: 'thing', name: 'x', why: 'a reason long enough' }] }));
    expect(bad.ok ? '' : bad.error).toContain('model_changes[0] must be');
  });

  it('shows the person approving what each phase touches and what the plan proposes', () => {
    const raw = planWith({ entities: ['Invoice'], invariants: ['I1'] }, { model_changes: [{ kind: 'entity', name: 'Receipt', why: 'A paid Invoice needs a record of payment' }] });
    const r = parsePlan(raw, { model: model() });
    if (!r.ok) throw new Error(r.error);
    const s = renderPlanSummary(r.plan);
    expect(s).toContain('Model: entities Invoice; invariants I1');
    expect(s).toContain('Model changes proposed (the plan does not make them');
    expect(s).toContain('entity Receipt (A paid Invoice needs a record of payment)');
  });
});

describe('invariant tests and the reviewer\'s model check', () => {
  const tests = (list: unknown) => ({ invariant_tests: list });
  it('the tester must name a test file for every invariant the plan touches', () => {
    const m = model();
    expect(invariantTestProblems({}, m, ['I1'])[0]).toContain('invariant_tests is missing');
    expect(invariantTestProblems(tests([]), m, [])).toEqual([]);
    expect(invariantTestProblems(tests([]), m, ['I1', 'I2'])[0]).toContain('no test is named for I1, I2');
    expect(invariantTestProblems(tests([{ invariant: 'I1', test_file: 'src/lib/core/invoice.test.ts' }]), m, ['I1'])).toEqual([]);
    expect(invariantTestProblems(tests([{ invariant: 'i1', test_file: 'tests/invoice.spec.ts' }]), m, ['I1'])).toEqual([]);
    expect(invariantTestProblems(tests([{ invariant: 'I1', test_file: 'src/lib/core/invoice.ts' }]), m, ['I1']).join('\n')).toContain('needs "test_file"');
    expect(invariantTestProblems(tests([{ invariant: 'I7', test_file: 'a.test.ts' }]), m, []).join('\n')).toContain('not an invariant of the model');
  });
  it('is part of the automation tester contract only when the project has a model', () => {
    const base = { phase: 'automation-tester', valid: true, test_suite: {}, coverage: {} } as Record<string, unknown>;
    expect(validateContract(base, 'automation-tester', {}).filter(e => /invariant_tests/.test(e))).toEqual([]);
    expect(validateContract(base, 'automation-tester', { model: model(), touchedInvariants: ['I1'] }).join(' ')).toContain('invariant_tests is missing');
  });
  it('tells the reviewer which touched invariants have no test', () => {
    const r = parsePlan(planWith({ entities: ['Invoice'], invariants: ['I1', 'I2'] }), { model: model() });
    if (!r.ok) throw new Error(r.error);
    const c = modelCheck(r.plan, { invariant_tests: [{ invariant: 'I1', test_file: 'a.test.ts' }, { invariant: 'I2', test_file: 'not-a-test.ts' }] });
    expect(c.touched).toEqual({ entities: ['Invoice'], invariants: ['I1', 'I2'], constraints: [] });
    expect(c.invariants_without_test).toEqual(['I2']);
    expect(modelCheck(r.plan, null).invariants_without_test).toEqual(['I1', 'I2']);
  });
});

describe('the orchestrator with a domain model', () => {
  const dir = tmp();
  const file = path.join(dir, 'glossary.md');
  const keys = ['FACTORY_LANGUAGE_FILE', 'FACTORY_REQUIRE_MODEL', 'FACTORY_DATA_DIR', 'FACTORY_IGNORE_WIP', 'FACTORY_CHARACTER_FILE', 'FACTORY_LOOKFEEL_FILE', 'FACTORY_MISSION_FILE'];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of keys) saved[k] = process.env[k];
    process.env.FACTORY_DATA_DIR = fs.mkdtempSync(path.join(dir, 'data-'));
    process.env.FACTORY_IGNORE_WIP = '1';
    process.env.FACTORY_LANGUAGE_FILE = file;
    for (const k of ['CHARACTER', 'LOOKFEEL', 'MISSION']) process.env[`FACTORY_${k}_FILE`] = path.join(dir, `no-${k}.md`);
    fs.writeFileSync(file, GLOSSARY);
  });
  afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  const run = (invoker: any) => new FactoryOrchestrator(invoker, false, undefined, retryConfig).executeWorkflow('Build an invoicing app', 1, {}, undefined, { until: 'reviewer' });

  it('hands the model to the agents that design, build, test and judge the domain, and a model check to the reviewer', async () => {
    const { invoker, inputsOf } = conformingInvoker();
    const state = await run(invoker);
    expect(state.status).not.toBe('failed');
    const has = (a: string, k: string) => inputsOf(a).some(i => k in i);
    for (const a of ['product-manager', 'software-architect', 'backend-engineer', 'frontend-engineer', 'automation-tester', 'e2e-tester', 'reviewer']) expect([a, has(a, 'domain_model')]).toEqual([a, true]);
    for (const a of ['analyzer', 'infrastructure-engineer', 'customer-support']) expect([a, has(a, 'domain_model')]).toEqual([a, false]);
    const dm = inputsOf('backend-engineer')[0].domain_model as { entities: Array<{ entity: string }>; invariants: string[] };
    expect(dm.entities.map(e => e.entity)).toEqual(['Customer', 'Invoice', 'Line']);
    expect(dm.invariants[0]).toBe("I1: A sent Invoice's total never changes.");
    const mc = inputsOf('reviewer')[0].modelCheck as { touched: { entities: string[]; invariants: string[] }; invariants_without_test: string[] };
    expect(mc.touched).toMatchObject({ entities: ['Customer'], invariants: ['I1'] });
    expect(mc.invariants_without_test).toEqual([]);
  });

  it('sends a plan back that names something the model does not have', async () => {
    const { invoker, inputsOf } = conformingInvoker();
    let bad = true;
    const wrapped = async (s: any, agent: string, input: Record<string, unknown>) => {
      const r = await invoker(s, agent, input);
      if (agent === 'software-architect' && bad) {
        bad = false;
        return { ...r, implementation_plan: { ...r.implementation_plan, phases: r.implementation_plan.phases.map((p: any) => ({ ...p, entities: ['Receipt'] })) } };
      }
      return r;
    };
    const state = await run(wrapped);
    expect(state.status).not.toBe('failed');
    const asks = inputsOf('software-architect');
    expect(asks).toHaveLength(2);
    expect(String((asks[1].repair as { problem: string }).problem)).toContain('"Receipt", which is not an entity in the domain model');
  });

  it('sends the tester back when it names no test for a touched invariant', async () => {
    const { invoker, inputsOf } = conformingInvoker();
    let bad = true;
    const wrapped = async (s: any, agent: string, input: Record<string, unknown>) => {
      const r = await invoker(s, agent, input);
      if (agent === 'automation-tester' && bad) { bad = false; return { ...r, invariant_tests: [] }; }
      return r;
    };
    const state = await run(wrapped);
    expect(state.status).not.toBe('failed');
    expect(inputsOf('automation-tester')).toHaveLength(2);
    expect(String((inputsOf('automation-tester')[1].repair as { problem: string }).problem)).toContain('no test is named for I1');
  });

  it('does not change what agents receive for a project with no model', async () => {
    fs.writeFileSync(file, GLOSSARY.replace(/## Model[\s\S]*$/, ''));
    const { invoker, inputsOf } = conformingInvoker();
    const state = await run(invoker);
    expect(state.status).not.toBe('failed');
    expect(state.model).toBeUndefined();
    for (const a of ['software-architect', 'automation-tester', 'reviewer']) expect(inputsOf(a).some(i => 'domain_model' in i || 'modelCheck' in i)).toBe(false);
  });
});

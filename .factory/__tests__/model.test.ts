import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseLanguage } from '../language';
import { loadModel, modelForAgents, parseModel, renderModelLine } from '../model';
import { runChecks } from '../verify';
import { offlineChecks } from '../verify/checks/offline';

const root = path.join(__dirname, '..', '..');
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'model-test-'));

const TERMS = `## Terms

| Term | Means | Avoid | Not to be confused with |
|---|---|---|---|
| Invoice | A request for payment that we send to a customer | bill, tab | Receipt |
| Customer | A business that pays us for the product | client, account | User |
| Line | One charged item on an Invoice | row, entry | Invoice |
| User | A person who signs in to act for a Customer | member | Customer |
`;

const MODEL = `## Model

### Entities

| Entity | Key fields | Relations |
|---|---|---|
| Customer | name | has many Invoice; has many User |
| Invoice | number, total, due date | belongs to one Customer; has many Line |
| Line | description, amount | belongs to one Invoice |
| User | email | belongs to one Customer |

### States

| Entity | States | Moves |
|---|---|---|
| Invoice | draft, sent, paid, void | draft > sent; sent > paid; sent > void; draft > void |

### Invariants

- I1: A sent Invoice's total never changes.
- I2: The total of an Invoice is the sum of its Line amounts.

### Constraints

- C1: Only a User of a Customer may void that Customer's Invoice.

### Events

| Event | Happens when |
|---|---|
| invoice.sent | An Invoice moves from draft to sent |
`;

const page = (model = MODEL, status = 'current', terms = TERMS): string => `# Glossary\n\nStatus: ${status}\nLast verified: 2026-11-30\nSources: interviews\n\nThe words.\n\n${terms}\n${model}`;
const terms = (md = page()) => { const l = parseLanguage(md); if (!l.ok) throw new Error(l.errors.join('; ')); return l.terms; };
const parse = (model: string) => parseModel(page(model), terms());
const errorsOf = (model: string): string[] => { const r = parse(model); return r.ok ? [] : r.errors; };

describe('the domain model', () => {
  it('reads entities, relations, states, rules and events', () => {
    const r = parse(MODEL);
    if (!r.ok) throw new Error(r.errors.join('; '));
    expect(r.model.entities.map(e => e.name)).toEqual(['Customer', 'Invoice', 'Line', 'User']);
    expect(r.model.entities[1].relations).toEqual([{ verb: 'belongs to', cardinality: 'one', target: 'Customer' }, { verb: 'has', cardinality: 'many', target: 'Line' }]);
    expect(r.model.states[0].moves).toHaveLength(4);
    expect(r.model.invariants.map(i => i.id)).toEqual(['I1', 'I2']);
    expect(r.model.invariants[1].entities).toEqual(['Invoice', 'Line']);
    expect(r.model.constraints[0].entities).toEqual(['Customer', 'Invoice', 'User']);
    expect(r.model.events[0]).toMatchObject({ name: 'invoice.sent', entity: 'Invoice' });
    expect(renderModelLine(r.model)).toBe('4 entities, 1 state machine, 2 invariants, 1 constraint, 1 event');
  });

  it('every entity must be a glossary term, and not a word the glossary avoids', () => {
    expect(errorsOf(MODEL.replace('| Line | description, amount | belongs to one Invoice |', '| Receipt | amount | belongs to one Invoice |').replace('has many Line', 'has many Receipt')).join('\n')).toContain('entity "Receipt" is not a term in the glossary');
    const r = parseModel(page(MODEL.replace('| Line |', '| Row |').replace('has many Line', 'has many Row'), 'current', TERMS), terms());
    expect(r.ok ? '' : r.errors.join('\n')).toContain('entity "Row" is not a term');
  });

  it('relations must name an entity of the model and use a known shape', () => {
    expect(errorsOf(MODEL.replace('has many Line', 'has many Payment')).join('\n')).toContain('"Payment", which is not an entity');
    expect(errorsOf(MODEL.replace('belongs to one Customer; has many Line', 'owned by Customer')).join('\n')).toContain('must read "<verb> one|many|zero or one <Entity>"');
  });

  it('a state machine needs two states, moves between known states, and reports an unreachable state', () => {
    expect(errorsOf(MODEL.replace('draft, sent, paid, void', 'draft')).join('\n')).toContain('needs at least two states');
    expect(errorsOf(MODEL.replace('sent > paid', 'sent > refunded')).join('\n')).toContain('"refunded", which is not one of its states');
    expect(errorsOf(MODEL.replace('draft > sent; sent > paid; sent > void; draft > void', '')).join('\n')).toContain('has states but no moves');
    expect(errorsOf(MODEL.replace('| Invoice | draft,', '| Receipt | draft,')).join('\n')).toContain('states are given for "Receipt"');
    const lost = parse(MODEL.replace('sent > paid; ', '').replace('paid, void', 'paid, void'));
    expect(lost.ok && lost.warnings.join('\n')).toContain('"paid" cannot be reached from "draft"');
  });

  it('a rule must name an entity, have a unique id with the right prefix, and a sensible length', () => {
    expect(errorsOf(MODEL.replace("- I1: A sent Invoice's total never changes.", '- I1: Totals never change after sending.')).join('\n')).toContain('I1 names no entity');
    expect(errorsOf(MODEL.replace('- I2:', '- I1:')).join('\n')).toContain('I1 is used twice');
    expect(errorsOf(MODEL.replace('- C1:', '- X1:')).join('\n')).toContain('must start with C');
    expect(errorsOf(MODEL.replace("A sent Invoice's total never changes.", 'Invoice fixed.')).join('\n')).toContain('I1 is too short');
  });

  it('warns when a rule uses a word the glossary avoids', () => {
    const r = parse(MODEL.replace('may void that Customer', 'may void that client'));
    expect(r.ok && r.warnings.join('\n')).toContain('uses "client"');
  });

  it('an event is entity.verb and starts with an entity', () => {
    expect(errorsOf(MODEL.replace('invoice.sent', 'InvoiceSent')).join('\n')).toContain('must be lower case words joined by dots');
    expect(errorsOf(MODEL.replace('invoice.sent', 'payment.sent')).join('\n')).toContain('"payment", which is not an entity');
  });

  it('rejects an empty model, a missing section, and placeholders', () => {
    expect(parseModel('# G\n\n## Terms\n', terms()).ok).toBe(false);
    expect(errorsOf('## Model\n\n### Entities\n\n| Entity | Key fields | Relations |\n|---|---|---|\n')).toContain('the model lists no entity');
    expect(errorsOf(MODEL.replace('| Customer | name |', '| Customer | <fields> |')).join('\n')).toContain('placeholders');
  });

  it('gives agents compact lines', () => {
    const r = parse(MODEL);
    if (!r.ok) throw new Error('parse');
    const a = modelForAgents(r.model) as any;
    expect(a.entities[1]).toEqual({ entity: 'Invoice', fields: ['number', 'total', 'due date'], relations: ['belongs to one Customer', 'has many Line'] });
    expect(a.states[0].moves[0]).toBe('draft > sent');
    expect(a.invariants[0]).toBe("I1: A sent Invoice's total never changes.");
    expect(a.events[0]).toBe('invoice.sent: An Invoice moves from draft to sent');
  });
});

describe('loading the model from the glossary page', () => {
  const write = (md: string): string => { const f = path.join(tmp(), 'glossary.md'); fs.writeFileSync(f, md); return f; };
  it('reports a missing file and a missing section differently', () => {
    expect(loadModel(path.join(tmp(), 'none.md'))).toEqual({ found: false, reason: 'no-file' });
    expect(loadModel(write(page('').replace('\n\n\n', '\n')))).toEqual({ found: false, reason: 'no-section' });
  });
  it('uses only a page whose Status is current', () => {
    expect(loadModel(write(page(MODEL, 'draft')))).toMatchObject({ found: true, skipped: expect.stringContaining('"draft"') });
    const ok = loadModel(write(page()));
    expect(ok).toMatchObject({ found: true, result: { ok: true } });
  });
  it('cannot use a model when the glossary itself cannot be used', () => {
    const bad = loadModel(write(page(MODEL, 'current', TERMS.replace('| Customer | A business that pays us for the product | client, account | User |', ''))));
    expect(bad).toMatchObject({ found: true, result: { ok: false } });
    expect(JSON.stringify(bad)).toContain('is not a term in the glossary');
  });
});

describe('the template and the check', () => {
  it('the glossary template has a Model section that stays a draft until filled in', () => {
    const f = path.join(root, 'templates', 'project', 'docs', 'wiki', 'glossary.md');
    expect(loadModel(f)).toMatchObject({ found: true, skipped: expect.stringContaining('"draft"') });
  });
  it('model-cli check passes a good page and fails a broken one', () => {
    const run = (f: string) => spawnSync('npx', ['ts-node', '.factory/model-cli.ts', 'check', f], { cwd: root, encoding: 'utf-8' });
    const good = path.join(tmp(), 'g.md'); fs.writeFileSync(good, page());
    const r = run(good);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('4 entities, 1 state machine, 2 invariants, 1 constraint, 1 event');
    const bad = path.join(tmp(), 'b.md'); fs.writeFileSync(bad, page(MODEL.replace('has many Line', 'has many Payment')));
    const r2 = run(bad);
    expect(r2.status).toBe(1);
    expect(r2.stderr).toContain('"Payment", which is not an entity');
  });
  it('project.model skips without a model, warns on a draft, passes a good one, fails a broken one', async () => {
    const row = offlineChecks.filter(c => c.id === 'project.model');
    const ctx = (dir: string) => ({ factoryRoot: root, projectDir: dir, flags: { quick: true, live: false as const, github: false, createLabels: false, brief: 'b', tokenCap: 1 } });
    const project = (md?: string): string => { const d = tmp(); if (md !== undefined) { fs.mkdirSync(path.join(d, 'docs', 'wiki'), { recursive: true }); fs.writeFileSync(path.join(d, 'docs', 'wiki', 'glossary.md'), md); } return d; };
    expect((await runChecks(ctx(project()), row))[0].status).toBe('skip');
    expect((await runChecks(ctx(project(page('', 'current').replace('\n\n\n', '\n'))), row))[0]).toMatchObject({ status: 'warn', detail: expect.stringContaining('## Model') });
    expect((await runChecks(ctx(project(page(MODEL, 'draft'))), row))[0].status).toBe('warn');
    expect((await runChecks(ctx(project(page())), row))[0]).toMatchObject({ status: 'pass', detail: '4 entities, 1 state machine, 2 invariants, 1 constraint, 1 event' });
    expect((await runChecks(ctx(project(page(MODEL.replace('has many Line', 'has many Payment')))), row))[0].status).toBe('fail');
  });
});

describe('when a model is required (O2)', () => {
  const { modelRequirement } = require('../model') as typeof import('../model');
  const dirWith = (files: Record<string, string> = {}): string => { const d = tmp(); for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), t); } return d; };

  it('is required for a project that declares a look and feel, and not for one that does not', () => {
    expect(modelRequirement(dirWith({ 'LOOKFEEL.md': '# x' }), {})).toMatchObject({ required: true, why: expect.stringContaining('user-facing feature') });
    expect(modelRequirement(dirWith(), {})).toMatchObject({ required: false, why: expect.stringContaining('no user-facing feature') });
    expect(modelRequirement(dirWith(), {}, true).required).toBe(true);
  });
  it('FACTORY_REQUIRE_MODEL beats project.config.json, which beats the default', () => {
    const ui = dirWith({ 'LOOKFEEL.md': '# x', 'project.config.json': JSON.stringify({ require_model: false }) });
    expect(modelRequirement(ui, {})).toMatchObject({ required: false, why: expect.stringContaining('require_model is false') });
    expect(modelRequirement(ui, { FACTORY_REQUIRE_MODEL: '1' })).toMatchObject({ required: true, why: 'FACTORY_REQUIRE_MODEL is on' });
    const lib = dirWith({ 'project.config.json': JSON.stringify({ require_model: true }) });
    expect(modelRequirement(lib, {}).required).toBe(true);
    expect(modelRequirement(lib, { FACTORY_REQUIRE_MODEL: '0' })).toMatchObject({ required: false, why: 'FACTORY_REQUIRE_MODEL is off' });
    expect(modelRequirement(dirWith({ 'project.config.json': 'not json' }), {}).required).toBe(false);
  });

  describe('project.model in npm run verify', () => {
    const row = offlineChecks.filter(c => c.id === 'project.model');
    const ctx = (dir: string) => ({ factoryRoot: root, projectDir: dir, flags: { quick: true, live: false as const, github: false, createLabels: false, brief: 'b', tokenCap: 1 } });
    const project = (glossary: string | null, extra: Record<string, string> = {}): string => {
      const d = tmp();
      if (glossary !== null) { fs.mkdirSync(path.join(d, 'docs', 'wiki'), { recursive: true }); fs.writeFileSync(path.join(d, 'docs', 'wiki', 'glossary.md'), glossary); }
      for (const [f, t] of Object.entries(extra)) fs.writeFileSync(path.join(d, f), t);
      return d;
    };
    const withEnv = async <T>(value: string | undefined, fn: () => Promise<T>): Promise<T> => {
      const before = process.env.FACTORY_REQUIRE_MODEL;
      if (value === undefined) delete process.env.FACTORY_REQUIRE_MODEL; else process.env.FACTORY_REQUIRE_MODEL = value;
      try { return await fn(); } finally { if (before === undefined) delete process.env.FACTORY_REQUIRE_MODEL; else process.env.FACTORY_REQUIRE_MODEL = before; }
    };
    const noModel = page('', 'current').replace('\n\n\n', '\n');

    it('warns when the glossary is current and has no model, so setup is not skipped by accident', async () => {
      const r = (await withEnv(undefined, () => runChecks(ctx(project(noModel)), row)))[0];
      expect(r).toMatchObject({ status: 'warn', detail: expect.stringContaining('current but has no "## Model"'), next: expect.stringContaining('/ontology') });
    });
    it('skips when the glossary is still a draft, and when there is no glossary and nothing is required', async () => {
      expect((await withEnv(undefined, () => runChecks(ctx(project(noModel.replace('Status: current', 'Status: draft'))), row)))[0].status).toBe('skip');
      expect((await withEnv(undefined, () => runChecks(ctx(project(null)), row)))[0].status).toBe('skip');
    });
    it('fails when a model is required and missing, a draft, or there is no glossary, and says why', async () => {
      const ui = { 'LOOKFEEL.md': '# x' };
      const missing = (await withEnv(undefined, () => runChecks(ctx(project(noModel, ui)), row)))[0];
      expect(missing).toMatchObject({ status: 'fail', detail: expect.stringContaining('a run stops without one because the project has a user-facing feature') });
      expect((await withEnv(undefined, () => runChecks(ctx(project(page(MODEL, 'draft'), ui)), row)))[0].status).toBe('fail');
      expect((await withEnv(undefined, () => runChecks(ctx(project(null, ui)), row)))[0]).toMatchObject({ status: 'fail', next: expect.stringContaining('/language') });
      expect((await withEnv('1', () => runChecks(ctx(project(noModel)), row)))[0].status).toBe('fail');
      expect((await withEnv('0', () => runChecks(ctx(project(noModel, ui)), row)))[0].status).toBe('warn');
    });
    it('passes a good model whether or not it is required', async () => {
      expect((await withEnv('1', () => runChecks(ctx(project(page())), row)))[0].status).toBe('pass');
    });
  });
});

describe('the orchestrator with a required model (O2)', () => {
  const { FactoryOrchestrator } = require('../orchestrator') as typeof import('../orchestrator');
  const { stubPayload } = require('../contracts') as typeof import('../contracts');
  const { retryConfig } = require('./fixtures') as typeof import('./fixtures');
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 100, costUsd: 0, turns: 1 };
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
  });
  afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  const run = async () => {
    const seen: string[] = [];
    const invoker = (async (_s: unknown, agent: string) => { seen.push(agent); return { phase: agent, valid: true, ...stubPayload(agent), usage }; }) as any;
    const state = await new FactoryOrchestrator(invoker, false, undefined, retryConfig).executeWorkflow('Build', 1, {}, undefined, { until: 'analyzer' });
    return { state, seen };
  };

  it('stops before any agent runs when a model is required and the glossary has none', async () => {
    fs.writeFileSync(file, page().replace(MODEL, ''));
    process.env.FACTORY_REQUIRE_MODEL = '1';
    const { state, seen } = await run();
    expect(state.status).toBe('failed');
    expect(seen).toEqual([]);
    expect(state.notes.join('\n')).toMatch(/has no "## Model" section.*The workflow stops here: FACTORY_REQUIRE_MODEL is on/);
  });
  it('stops when the model is still a draft, and says its Status is not current', async () => {
    fs.writeFileSync(file, page(MODEL, 'draft'));
    process.env.FACTORY_REQUIRE_MODEL = '1';
    const { state, seen } = await run();
    expect(state.status).toBe('failed');
    expect(seen).toEqual([]);
    expect(state.notes.join('\n')).toMatch(/domain model in .* is not used: its Status is "draft", not "current"\. The workflow stops here/);
  });
  it('carries on with a note when the model is missing and not required', async () => {
    fs.writeFileSync(file, page().replace(MODEL, ''));
    process.env.FACTORY_REQUIRE_MODEL = '0';
    const { state, seen } = await run();
    expect(state.status).not.toBe('failed');
    expect(seen.length).toBeGreaterThan(0);
    expect(state.notes.join('\n')).toContain('No domain model:');
  });
  it('always stops on a model that is broken, required or not', async () => {
    fs.writeFileSync(file, page(MODEL.replace('has many Line', 'has many Payment')));
    process.env.FACTORY_REQUIRE_MODEL = '0';
    const { state, seen } = await run();
    expect(state.status).toBe('failed');
    expect(seen).toEqual([]);
    expect(state.notes.join('\n')).toContain('"Payment", which is not an entity');
  });
  it('runs on a good model and records what it checked', async () => {
    fs.writeFileSync(file, page());
    process.env.FACTORY_REQUIRE_MODEL = '1';
    const { state, seen } = await run();
    expect(state.status).not.toBe('failed');
    expect(seen.length).toBeGreaterThan(0);
    expect(state.notes.join('\n')).toContain('Domain model checked: 4 entities, 1 state machine, 2 invariants, 1 constraint, 1 event');
  });
});

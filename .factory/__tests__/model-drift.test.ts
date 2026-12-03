import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { driftReport } from '../model-drift';
import type { DriftInput } from '../model-drift';
import { evaluatePolicy, parsePolicy } from '../policy-engine';

const root = path.join(__dirname, '..', '..');
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'model-drift-'));
const now = new Date('2026-12-03T00:00:00Z');
const base = (over: Partial<DriftInput> = {}): DriftInput => ({ model: { state: 'current', verified: '2026-11-20' }, required: true, requiredWhy: 'the project has a user-facing feature', now, staleDays: 90, ...over });
const finding = (severity: 'error' | 'warning', message: string) => ({ severity, rule: 'state-not-in-model' as const, file: 'src/lib/core/invoice.ts', line: 3, message });

describe('the drift report', () => {
  it('says nothing needs attention when the model is current and the code agrees', () => {
    const r = driftReport(base({ code: { findings: [], files: 4 } }));
    expect(r.attention).toBe(false);
    expect(r.markdown).toContain('## The domain model and the project agree');
    expect(r.markdown).toContain('4 core file(s) read');
    expect(driftReport(base()).markdown).toContain('there is no core code to compare yet');
  });
  it('flags a model that has not been verified for too long, or never', () => {
    const old = driftReport(base({ model: { state: 'current', verified: '2026-06-01' } }));
    expect(old.attention).toBe(true);
    expect(old.items[0]).toContain('last verified 185 days ago (over 90)');
    expect(driftReport(base({ model: { state: 'current' } })).items[0]).toContain('no "Last verified" date');
  });
  it('flags differences between the code and the model, errors and warnings separately', () => {
    const r = driftReport(base({ code: { files: 2, findings: [finding('error', 'Invoice has the state "lost" in code'), finding('warning', 'the model gives Invoice the states paid')] } }));
    expect(r.items).toHaveLength(2);
    expect(r.items[0]).toMatch(/^1 thing\(s\) in the code the model does not allow: Invoice has the state "lost"/);
    expect(r.items[1]).toMatch(/^1 difference\(s\) between the code and the model to read/);
    expect(r.markdown).toContain('Either the code or the model is behind.');
    expect(r.markdown).toContain('npm run model:code-check');
  });
  it('a missing or draft model matters only when one is required; an unusable one always does', () => {
    expect(driftReport(base({ model: { state: 'none' } })).attention).toBe(true);
    expect(driftReport(base({ model: { state: 'none' }, required: false })).attention).toBe(false);
    expect(driftReport(base({ model: { state: 'none' }, required: false })).markdown).toContain('none is required');
    expect(driftReport(base({ model: { state: 'draft', reason: 'its Status is "draft"' } })).attention).toBe(true);
    expect(driftReport(base({ model: { state: 'draft', reason: 'x' }, required: false })).attention).toBe(false);
    expect(driftReport(base({ model: { state: 'unusable', errors: ['entity "Receipt" is not a term'] }, required: false })).items[0]).toContain('cannot be used');
  });
});

describe('npm run model:drift', () => {
  const GLOSSARY = `# Glossary

Status: current
Last verified: VERIFIED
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
| Invoice | number | belongs to one Customer; has many Line |
| Line | amount | belongs to one Invoice |

### States

| Entity | States | Moves |
|---|---|---|
| Invoice | draft, sent | draft > sent |

### Invariants

- I1: A sent Invoice's total never changes.
`;
  const project = (verified: string, code?: string): string => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'docs', 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(d, 'docs', 'wiki', 'glossary.md'), GLOSSARY.replace('VERIFIED', verified));
    fs.writeFileSync(path.join(d, 'project.config.json'), JSON.stringify({ require_model: true }));
    if (code) { fs.mkdirSync(path.join(d, 'src', 'lib', 'core'), { recursive: true }); fs.writeFileSync(path.join(d, 'src', 'lib', 'core', 'invoice.ts'), code); }
    return d;
  };
  const cli = (cwd: string) => spawnSync('npx', ['ts-node', path.join(root, '.factory', 'model-drift-cli.ts'), '--markdown'], { cwd, encoding: 'utf-8', env: { ...process.env, FACTORY_REQUIRE_MODEL: '' } });
  const today = new Date().toISOString().slice(0, 10);

  it('exits 0 when the model is fresh and the code agrees, 1 when the code allows more', () => {
    const ok = cli(project(today, "export type InvoiceStatus = 'draft' | 'sent';\nexport const invoiceTransitions = { draft: ['sent'], sent: [] } as const;"));
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('agree');
    const bad = cli(project(today, "export type InvoiceStatus = 'draft' | 'sent' | 'lost';"));
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain('The domain model and the project have drifted');
  });
  it('exits 1 when the model is stale', () => {
    const r = cli(project('2025-01-01'));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('days ago');
  });
  it('exits 0 for a project with no model that does not need one', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'project.config.json'), JSON.stringify({ require_model: false }));
    expect(cli(d).status).toBe(0);
  });
});

describe('who may change the model', () => {
  const policy = parsePolicy(JSON.parse(fs.readFileSync(path.join(root, '.factory', 'policy.json'), 'utf-8')));
  const pr = (files: string[]) => ({ branch: 'feature/x', files, changedLines: 10, labels: [] as string[] });
  it('a change to the glossary page, where the model lives, always needs a person, though it is a markdown file', () => {
    const d = evaluatePolicy(policy, pr(['docs/wiki/glossary.md']));
    expect(d.autoMerge).toBe(false);
    expect(d.reasons.join(' ')).toContain('protected paths changed: docs/wiki/glossary.md');
    expect(evaluatePolicy(policy, pr(['docs/wiki/product.md'])).autoMerge).toBe(true);
  });
  it('the weekly job exists, runs the drift check and keeps one issue open', () => {
    const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'model-drift.yml'), 'utf-8');
    expect(wf).toMatch(/cron: '\d+ \d+ \* \* 2'/);
    expect(wf).toContain('workflow_dispatch');
    expect(wf).toContain('npm run --silent model:drift -- --markdown');
    expect(wf).toContain("label = 'model-drift'");
    expect(wf).toContain('state: \'closed\'');
    expect(wf).toMatch(/permissions:\n\s+contents: read\n\s+issues: write/);
  });
});

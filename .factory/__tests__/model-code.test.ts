import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseLanguage } from '../language';
import { parseModel } from '../model';
import type { Model } from '../model';
import { checkModelCode, renderCodeFindings } from '../model-code';
import { runChecks } from '../verify';
import { offlineChecks } from '../verify/checks/offline';

const root = path.join(__dirname, '..', '..');
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'model-code-'));

const GLOSSARY = `# Glossary

Status: current
Last verified: 2026-12-03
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
| Invoice | number, total, due date | belongs to one Customer; has many Line |
| Line | description, amount | belongs to one Invoice |

### States

| Entity | States | Moves |
|---|---|---|
| Invoice | draft, sent, paid, void | draft > sent; sent > paid; sent > void; draft > void |

### Invariants

- I1: A sent Invoice's total never changes.

### Events

| Event | Happens when |
|---|---|
| invoice.sent | An Invoice moves from draft to sent |
`;
const loaded = () => {
  const l = parseLanguage(GLOSSARY);
  if (!l.ok) throw new Error(l.errors.join('; '));
  const m = parseModel(GLOSSARY, l.terms);
  if (!m.ok) throw new Error(m.errors.join('; '));
  return { model: m.model as Model, terms: l.terms };
};
const run = (code: string, name = 'src/lib/core/invoice.ts') => { const { model, terms } = loaded(); return checkModelCode(model, terms, [{ path: name, text: code }]); };
const rules = (code: string) => run(code).map(f => `${f.severity}:${f.rule}`);

const GOOD = `
export type InvoiceStatus = 'draft' | 'sent' | 'paid' | 'void';
export const invoiceTransitions: Record<InvoiceStatus, InvoiceStatus[]> = {
  draft: ['sent', 'void'],
  sent: ['paid', 'void'],
  paid: [],
  void: []
};
export interface Invoice { number: string; total: number; dueDate: string }
export const SENT = 'invoice.sent';
`;

describe('checking the core code against the domain model', () => {
  it('is quiet when the code agrees with the model', () => {
    expect(run(GOOD)).toEqual([]);
    expect(renderCodeFindings([], 3)).toBe('The core code agrees with the domain model (3 file(s) read).');
  });

  it('a state in code that the model does not have is an error, with the model\'s states named', () => {
    const f = run(GOOD.replace("'void';\nexport const", "'void' | 'refunded';\nexport const"));
    expect(f.map(x => `${x.severity}:${x.rule}`)).toContain('error:state-not-in-model');
    const e = f.find(x => x.rule === 'state-not-in-model')!;
    expect(e.message).toBe('Invoice has the state "refunded" in code, but the model\'s states are draft, sent, paid, void: decide it in the model first');
    expect(e.file).toBe('src/lib/core/invoice.ts');
    expect(e.line).toBe(2);
  });

  it('a move the code allows and the model does not is an error', () => {
    const f = run(GOOD.replace('paid: [],', "paid: ['sent'],"));
    const e = f.find(x => x.rule === 'move-not-in-model')!;
    expect(e.severity).toBe('error');
    expect(e.message).toContain('lets Invoice move paid > sent, which the model does not allow');
  });

  it('reads enums, as const tables and string keys too', () => {
    const f = run(`export enum InvoiceState { Draft = 'draft', Sent = 'sent', Paid = 'paid', Void = 'void', Lost = 'lost' }
const invoiceMoves = { 'draft': ['sent'], sent: ['paid'], paid: ['draft'] } as const;`);
    expect(f.filter(x => x.severity === 'error').map(x => x.rule).sort()).toEqual(['move-not-in-model', 'state-not-in-model']);
  });

  it('what the model has and the code lacks is a warning', () => {
    const f = run(`export type InvoiceStatus = 'draft' | 'sent';
export const invoiceTransitions = { draft: ['sent'], sent: [] } as const;`);
    expect(f.every(x => x.severity === 'warning')).toBe(true);
    expect(f.find(x => x.rule === 'state-missing-in-code')!.message).toContain('paid, void');
    expect(f.find(x => x.rule === 'move-missing-in-code')!.message).toContain('sent > paid');
  });

  it('states for a thing the model gives none is a warning', () => {
    const f = run(`export type LineStatus = 'open' | 'closed';`);
    expect(f.map(x => `${x.severity}:${x.rule}`)).toEqual(['warning:no-states-in-model']);
  });

  it('an event about an entity that the model does not list is a warning; one it lists, or about no entity, is not', () => {
    expect(rules(`const a = 'invoice.sent';`)).toEqual([]);
    expect(rules(`const a = 'invoice.refunded';`)).toEqual(['warning:event-not-in-model']);
    expect(rules(`const a = 'user.created'; const b = 'package.json'; import x from 'invoice.ts';`)).toEqual([]);
  });

  it('exported names that use a word the glossary says to avoid are warnings; local names are not', () => {
    const f = run(`export interface BillRun { id: string }\nexport function clientTotal() { return 1 }\nconst tab = 1;`);
    expect(f.map(x => x.rule)).toEqual(['avoid-word', 'avoid-word']);
    expect(f[0].message).toContain('uses "Bill", a word the glossary says to avoid (use "Invoice")');
    expect(f[1].message).toContain('"client"');
  });

  it('the key fields the model names should be on the entity type', () => {
    const f = run(`export interface Invoice { number: string; total: number }`);
    expect(f.map(x => x.rule)).toEqual(['field-missing']);
    expect(f[0].message).toContain('key field "due date"');
    expect(rules(`export type Invoice = { number: string; total: number; due_date: string }`)).toEqual([]);
  });

  it('puts errors first, with file and line', () => {
    const f = run(`export interface BillRun { id: string }\nexport type InvoiceStatus = 'draft' | 'sent' | 'paid' | 'void' | 'lost';`);
    expect(f.map(x => x.severity)).toEqual(['error', 'warning']);
    expect(renderCodeFindings(f, 1)).toMatch(/^- error: src\/lib\/core\/invoice\.ts:2 Invoice has the state "lost"/);
  });
});

describe('npm run model:code-check and project.model-code', () => {
  const project = (code: string | null, extra: Record<string, string> = {}): string => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'docs', 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(d, 'docs', 'wiki', 'glossary.md'), GLOSSARY);
    if (code !== null) { fs.mkdirSync(path.join(d, 'src', 'lib', 'core'), { recursive: true }); fs.writeFileSync(path.join(d, 'src', 'lib', 'core', 'invoice.ts'), code); }
    for (const [f, t] of Object.entries(extra)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), t); }
    return d;
  };
  const cli = (cwd: string) => spawnSync('npx', ['ts-node', path.join(root, '.factory', 'model-code-cli.ts')], { cwd, encoding: 'utf-8' });

  it('the CLI passes a core that agrees, fails one that allows more than the model, and skips with nothing to read', () => {
    expect(cli(project(GOOD)).status).toBe(0);
    const bad = cli(project(GOOD.replace('paid: [],', "paid: ['sent'],")));
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain('lets Invoice move paid > sent');
    expect(cli(project(null)).stdout).toContain('nothing to check yet');
    const none = tmp();
    expect(cli(none).stdout).toContain('No current domain model');
  });
  it('the CLI leaves test files and components out of the core', () => {
    const d = project(GOOD, { 'src/lib/core/invoice.test.ts': "export type InvoiceStatus = 'lost';", 'src/lib/core/Card.svelte': '<p></p>' });
    expect(cli(d).status).toBe(0);
  });
  it('the verify row skips, passes, warns and fails', async () => {
    const row = offlineChecks.filter(c => c.id === 'project.model-code');
    const ctx = (dir: string) => ({ factoryRoot: root, projectDir: dir, flags: { quick: true, live: false as const, github: false, createLabels: false, brief: 'b', tokenCap: 1 } });
    const status = async (dir: string) => (await runChecks(ctx(dir), row))[0].status;
    expect(await status(tmp())).toBe('skip');
    expect(await status(project(null))).toBe('skip');
    expect(await status(project(GOOD))).toBe('pass');
    expect(await status(project(`export type InvoiceStatus = 'draft' | 'sent';`))).toBe('warn');
    expect(await status(project(GOOD.replace('paid: [],', "paid: ['sent'],")))).toBe('fail');
  });
});

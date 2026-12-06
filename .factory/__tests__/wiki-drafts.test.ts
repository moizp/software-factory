import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { stubConcept } from '../concept';
import { pendingExchange, recordAnswer } from '../human';
import { FactoryOrchestrator } from '../orchestrator';
import { wikiDraftsDir } from '../paths';
import { stubPayload } from '../contracts';
import { loadWorkflowState, saveWorkflowState } from '../state';
import { checkWiki } from '../wiki';
import { exportToWiki, lastDecisionNumber, planExport, readDrafts, renderAlignmentDrafts } from '../wiki-drafts';
import { retryConfig } from './fixtures';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-drafts-'));
const TEMPLATE = path.join(__dirname, '..', '..', 'templates', 'project', 'docs', 'wiki');
/** A copy of the project wiki template, with its one decision. */
const wiki = (): string => { const d = tmp(); fs.cpSync(TEMPLATE, d, { recursive: true }); return d; };

const concept = () => ({
  ...stubConcept(),
  rejected: [{ option: 'Customer accounts', why: 'A link is enough for the first release' }, { option: 'Paying by invoice number', why: 'Numbers can be guessed' }],
  assumed_changes: [{ change: 'Support stops emailing invoice copies', affects: 'Support team' }],
  terms: [{ term: 'Payment link', means: 'The address a customer opens to pay one invoice', avoid: 'pay URL' }],
  open_questions: [{ question: 'Which card processor do we use?', owner: 'Finance lead' }]
});
const exchange = (question: string, answer: string, intent = 'clarify', by = 'dana') => ({
  id: 'alignment-1', phase: 'alignment', request: { intent, question, context: 'I would say customers, because they pay', urgency: 'low' as const, format: 'free_text' as const },
  askedAt: 't', answer: { value: answer, by, answeredAt: 't' }
});
const input = (over = {}) => ({ workflowId: 'wf-1', brief: 'Let customers pay invoices.\nBy card.', date: '2026-12-06', concept: concept(), exchanges: [exchange('Who is this for?', 'Customers who owe money'), exchange('Is this the design?', 'approve', 'approve-concept')], ...over });

describe('the pages the alignment stage drafts', () => {
  it('records the dialogue: the request, each question with its recommendation and answer, the confirmation', () => {
    const files = renderAlignmentDrafts(input());
    const name = Object.keys(files).find(f => f.startsWith('dialogue/'))!;
    expect(name).toBe('dialogue/2026-12-06-people-can-see-and-pay-their-invoices.md');
    const page = files[name];
    expect(page).toContain('Status: draft');
    expect(page).toContain('Sources: workflow wf-1; dana');
    expect(page).toContain('> Let customers pay invoices.\n> By card.');
    expect(page).toContain('- **Who is this for?**\n  - Recommended: I would say customers, because they pay\n  - Answer: Customers who owe money');
    expect(page).toContain('- Confirmation: approve');
    expect(page).toContain('- D1 A customer opens an invoice from a link and pays it');
    expect(page).toContain('- **Payment link**: The address a customer opens to pay one invoice (avoid: pay URL)');
    expect(page).toContain('- Which card processor do we use? (Finance lead)');
  });
  it('says so when nothing needed asking', () => {
    const page = Object.values(renderAlignmentDrafts(input({ exchanges: [] }))).find(p => p.startsWith('# Alignment dialogue'))!;
    expect(page).toContain('No questions were needed');
  });
  it('makes a decision record for each option set aside and each change assumed of people', () => {
    const files = renderAlignmentDrafts(input());
    expect(Object.keys(files).filter(f => f.startsWith('decisions/')).sort()).toEqual([
      'decisions/0001-not-building-customer-accounts.md', 'decisions/0002-not-building-paying-by-invoice-number.md', 'decisions/0003-assuming-support-stops-emailing-invoice-copies.md'
    ]);
    const d = files['decisions/0001-not-building-customer-accounts.md'];
    expect(d).toContain('## Context\n\nThe design being aligned on: People can see and pay their invoices');
    expect(d).toContain('## Decision\n\nWe are not building Customer accounts.');
    expect(d).toContain('Why: A link is enough for the first release.');
    expect(files['decisions/0003-assuming-support-stops-emailing-invoice-copies.md']).toContain('It affects Support team.');
    const dialogue = Object.entries(files).find(([k]) => k.startsWith('dialogue/'))![1];
    expect(dialogue).toContain('- [Not building Customer accounts](../decisions/0001-not-building-customer-accounts.md)');
  });
  it('is made of pages the wiki accepts, as drafts, and never touches the glossary', () => {
    const files = renderAlignmentDrafts(input());
    const d = wiki();
    const { write } = planExport(files, ['README.md', 'decisions/0001-record-decisions.md']);
    expect(Object.keys(write).some(f => f.includes('glossary'))).toBe(false);
    const merged = { ...Object.fromEntries(Object.keys(write).map(k => [k, write[k]])), 'decisions/0001-record-decisions.md': fs.readFileSync(path.join(d, 'decisions/0001-record-decisions.md'), 'utf-8') };
    const issues = checkWiki({ ...merged, 'README.md': '# Wiki\n\nStatus: current\nLast verified: 2026-12-06\n\nThe index.\n' }, { exists: () => true }).filter(i => i.severity === 'error' && i.path !== 'README.md');
    expect(issues).toEqual([]);
    for (const p of Object.values(files)) expect(p).toContain('Status: draft');
  });
});

describe('putting them in the wiki', () => {
  it('numbers decisions after the ones already there and keeps the links right', () => {
    expect(lastDecisionNumber(['README.md', 'decisions/0001-a.md', 'decisions/0007-b.md', 'dialogue/x.md'])).toBe(7);
    expect(lastDecisionNumber([])).toBe(0);
    const { write, skipped } = planExport(renderAlignmentDrafts(input()), ['decisions/0001-a.md', 'decisions/0003-b.md']);
    expect(skipped).toEqual([]);
    expect(Object.keys(write).filter(f => f.startsWith('decisions/')).sort()[0]).toBe('decisions/0004-not-building-customer-accounts.md');
    const dialogue = Object.entries(write).find(([k]) => k.startsWith('dialogue/'))![1];
    expect(dialogue).toContain('(../decisions/0004-not-building-customer-accounts.md)');
    expect(dialogue).not.toContain('(../decisions/0001-');
  });
  it('does not touch a page that is already there', () => {
    const drafts = renderAlignmentDrafts(input());
    const dialogue = Object.keys(drafts).find(f => f.startsWith('dialogue/'))!;
    const { write, skipped } = planExport(drafts, [dialogue]);
    expect(skipped).toEqual([dialogue]);
    expect(dialogue in write).toBe(false);
  });

  const stage = (over = {}) => {
    const dir = tmp();
    fs.mkdirSync(dir, { recursive: true });
    for (const [f, t] of Object.entries(renderAlignmentDrafts(input(over)))) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); }
    return dir;
  };
  it('reports without writing, then writes as drafts, refreshes the index and leaves a wiki that checks clean', () => {
    const w = wiki(); const drafts = stage();
    const dry = exportToWiki({ draftsDir: drafts, wikiDir: w, write: false });
    expect(dry).toMatchObject({ wrote: false, problems: [] });
    expect(dry.written).toHaveLength(4);
    expect(fs.existsSync(path.join(w, 'dialogue'))).toBe(false);
    const done = exportToWiki({ draftsDir: drafts, wikiDir: w, write: true });
    expect(done.wrote).toBe(true);
    expect(done.written).toContain('decisions/0002-not-building-customer-accounts.md');
    expect(fs.readFileSync(path.join(w, 'README.md'), 'utf-8')).toContain('Not building Customer accounts');
    const files = readDrafts(w);
    // the template's own product page points at a MISSION.md this temporary wiki lacks; only what the export touched is checked
    expect(checkWiki(files, { exists: rel => fs.existsSync(path.resolve(w, rel)) }).filter(i => i.severity === 'error' && (done.written.includes(i.path) || i.path === 'README.md'))).toEqual([]);
    const again = exportToWiki({ draftsDir: drafts, wikiDir: w, write: true });
    expect(again.written.filter(f => f.startsWith('dialogue/'))).toEqual([]);
    expect(again.skipped.some(f => f.startsWith('dialogue/'))).toBe(true);
  });
  it('writes nothing when a page would break the wiki\'s checks, such as a pasted secret', () => {
    const w = wiki(); const drafts = stage({ brief: `Pay with this key ghp_${'a'.repeat(36)} please` });
    const r = exportToWiki({ draftsDir: drafts, wikiDir: w, write: true });
    expect(r.wrote).toBe(false);
    expect(r.problems.join('\n')).toContain('GitHub token');
    expect(fs.existsSync(path.join(w, 'dialogue'))).toBe(false);
  });
  it('says what is missing: drafts, or a wiki to put them in', () => {
    expect(exportToWiki({ draftsDir: tmp(), wikiDir: wiki(), write: true }).problems[0]).toContain('no drafted pages');
    expect(exportToWiki({ draftsDir: stage(), wikiDir: tmp(), write: true }).problems[0]).toContain('there is no wiki');
  });
  it('is a command that explains itself without an id', () => {
    const r = spawnSync('npx', ['ts-node', path.join(__dirname, '..', 'wiki-drafts-cli.ts')], { encoding: 'utf-8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage: wiki-drafts <workflow id> [--write]');
  }, 60000);
});

describe('a run that drafts them', () => {
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 100, costUsd: 0, turns: 1 };
  const saved = { ...process.env };
  beforeEach(() => { Object.assign(process.env, { FACTORY_IGNORE_WIP: '1', FACTORY_ALIGNMENT: '1', FACTORY_CONCEPT_APPROVAL: '1' }); });
  afterEach(() => { process.env = { ...saved }; });
  const invoker = (async (_s: any, agent: string) => (agent === 'alignment'
    ? { phase: agent, valid: true, usage, design_concept: concept() }
    : { phase: agent, valid: true, ...stubPayload(agent), usage })) as any;
  const run = (prior?: any) => new FactoryOrchestrator(invoker, false, undefined, retryConfig).executeWorkflow('Let customers pay invoices', 1, prior?.config ?? {}, prior, { until: 'software-architect' });

  it('writes the pages once a person has confirmed the concept, and says how to add them to the wiki', async () => {
    const paused = await run();
    expect(pendingExchange(paused.humanRequests)).toBeTruthy();
    expect(fs.existsSync(wikiDraftsDir(paused.id))).toBe(false);
    saveWorkflowState({ ...paused, humanRequests: recordAnswer(paused.humanRequests, 'approve', 'dana') ?? paused.humanRequests });
    const done = await run(loadWorkflowState(paused.id)!);
    const drafts = readDrafts(wikiDraftsDir(done.id));
    expect(Object.keys(drafts).sort()).toEqual([
      expect.stringMatching(/^decisions\/0001-not-building-customer-accounts/), expect.stringMatching(/^decisions\/0002-/), expect.stringMatching(/^decisions\/0003-assuming-/), expect.stringMatching(/^dialogue\//)
    ]);
    const dialogue = Object.entries(drafts).find(([k]) => k.startsWith('dialogue/'))![1];
    expect(dialogue).toContain('- Confirmation: approve');
    expect(dialogue).toContain('Sources: workflow');
    expect(dialogue).toContain('dana');
    expect(done.notes.filter(n => n.includes('Wiki drafts:'))).toHaveLength(1);
    expect(done.notes.join('\n')).toContain(`npm run factory:wiki-drafts -- ${done.id} --write`);
  });
  it('writes them straight away when the confirmation is off, and not at all when alignment is', async () => {
    process.env.FACTORY_CONCEPT_APPROVAL = '0';
    const s = await run();
    expect(Object.keys(readDrafts(wikiDraftsDir(s.id))).length).toBe(4);
    process.env.FACTORY_ALIGNMENT = '0';
    const none = await run();
    expect(fs.existsSync(wikiDraftsDir(none.id))).toBe(false);
  });
});

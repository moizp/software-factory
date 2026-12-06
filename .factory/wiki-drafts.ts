import * as fs from 'fs';
import * as path from 'path';
import { DesignConcept, renderConceptSummary } from './concept';
import { HumanExchange } from './human';
import { INDEX_FILE, checkWiki, readWiki, updateIndex } from './wiki';

/**
 * G1-c: what the alignment stage learned becomes wiki pages, as drafts. The dialogue (who was asked what, and what they
 * answered), the decisions that cost something to reverse (what was set aside, what the design assumes of people) and the
 * words the design proposes. A workflow keeps them next to its saved state; `npm run factory:wiki-drafts` copies them into
 * the project's wiki on request, and a person reviews them in a pull request before any is marked current. The glossary is
 * never edited here: proposed words go on the dialogue page, because a person merges every change to the project's words.
 * Everything here is pure except `readDrafts`, `writeDrafts` and `exportToWiki`.
 */

/** Lower-case words joined by hyphens, cut at a whole word. */
const slug = (text: string, max = 48): string => {
  const all = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (all.length <= max) return all || 'page';
  const cut = all.slice(0, max + 1);
  return (cut.endsWith('-') ? cut : cut.slice(0, cut.lastIndexOf('-') > 0 ? cut.lastIndexOf('-') : max)).replace(/-+$/, '').slice(0, max).replace(/-+$/, '') || 'page';
};
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const clip = (text: string, n: number): string => (text.length <= n ? text : `${text.slice(0, n - 1).trimEnd()}…`);
const pad = (n: number): string => String(n).padStart(4, '0');

export interface DraftInput {
  workflowId: string;
  /** The original request, quoted as it was given. */
  brief: string;
  /** YYYY-MM-DD */
  date: string;
  concept: DesignConcept;
  /** The questions asked of a person during the workflow; the alignment stage's are the ones used. */
  exchanges?: HumanExchange[];
}

/** A page's path inside the wiki, mapped to its text. Decision pages are numbered from 0001; export renumbers them. */
export type Drafts = Record<string, string>;

function decisionPage(title: string, date: string, workflowId: string, purpose: string, decision: string, consequences: string): string {
  return [
    `# ${title}`,
    '',
    'Status: draft',
    `Last verified: ${date}`,
    `Sources: workflow ${workflowId}; the design concept confirmed in it`,
    '',
    `${clip(decision, 200)} Proposed in the alignment dialogue and waiting for a person to make it current.`,
    '',
    '## Context',
    '',
    `The design being aligned on: ${oneLine(purpose)}`,
    '',
    '## Decision',
    '',
    decision,
    '',
    '## Consequences',
    '',
    consequences,
    ''
  ].join('\n');
}

export function renderAlignmentDrafts(input: DraftInput): Drafts {
  const { concept: c } = input;
  const files: Drafts = {};
  const decisions: Array<{ file: string; title: string }> = [];
  let n = 0;
  const add = (title: string, decision: string, consequences: string): void => {
    n += 1;
    const file = `decisions/${pad(n)}-${slug(title)}.md`;
    files[file] = decisionPage(title, input.date, input.workflowId, c.purpose, decision, consequences);
    decisions.push({ file, title });
  };
  for (const r of c.rejected) add(`Not building ${clip(oneLine(r.option), 60)}`, `We are not building ${oneLine(r.option)}.`, `Why: ${oneLine(r.why)}. Anyone who wants it back should say what changed since.`);
  for (const a of c.assumed_changes) add(`Assuming ${clip(oneLine(a.change), 60)}`, `The design assumes this happens alongside the code: ${oneLine(a.change)}.`, `It affects ${oneLine(a.affects)}. Until a person owns it, the design is only partly delivered.`);

  const asked = (input.exchanges ?? []).filter(e => e.phase === 'alignment' && e.request.intent !== 'approve-concept');
  const confirmations = (input.exchanges ?? []).filter(e => e.phase === 'alignment' && e.request.intent === 'approve-concept' && e.answer);
  const dialogue = [
    `# Alignment dialogue: ${clip(oneLine(c.purpose), 70)}`,
    '',
    'Status: draft',
    `Last verified: ${input.date}`,
    `Sources: workflow ${input.workflowId}${[...new Set([...asked, ...confirmations].map(e => e.answer?.by).filter(Boolean))].map(by => `; ${by}`).join('')}`,
    '',
    `The questions asked of a person before the architect designed this, what they answered and the concept they confirmed.`,
    '',
    '## The request',
    '',
    ...input.brief.trim().split('\n').map(l => `> ${l}`),
    '',
    '## Questions and answers',
    '',
    ...(asked.length ? asked.flatMap(e => [`- **${oneLine(e.request.question)}**`, ...(e.request.context ? [`  - Recommended: ${oneLine(e.request.context)}`] : []), `  - Answer: ${e.answer ? oneLine(e.answer.value) : 'not answered'}`]) : ['No questions were needed: the brief and the analysis answered what the design depended on.']),
    ...(confirmations.length ? ['', ...confirmations.map(e => `- Confirmation: ${oneLine(e.answer!.value)}`)] : []),
    '',
    '## The concept',
    '',
    ...renderConceptSummary(c, 20000).split('\n'),
    '',
    '## Words this design proposes',
    '',
    ...(c.terms.length ? ['A person adds these to the glossary by pull request; this page does not change it.', '', ...c.terms.map(t => `- **${t.term}**: ${oneLine(t.means)}${t.avoid ? ` (avoid: ${t.avoid})` : ''}`)] : ['None.']),
    '',
    '## Left open',
    '',
    ...(c.open_questions.length ? c.open_questions.map(q => `- ${oneLine(q.question)} (${oneLine(q.owner)})`) : ['Nothing.']),
    '',
    '## Decisions it produced',
    '',
    ...(decisions.length ? decisions.map(d => `- [${d.title}](../${d.file})`) : ['None.']),
    ''
  ].join('\n');
  files[`dialogue/${input.date}-${slug(c.purpose, 40)}.md`] = dialogue;
  return files;
}

/** The highest NNNN among `decisions/NNNN-*.md` in a wiki's files; 0 when there are none. */
export function lastDecisionNumber(files: string[]): number {
  return files.reduce((max, f) => { const m = /^decisions\/(\d{4})-/.exec(f.replace(/\\/g, '/')); return m ? Math.max(max, Number(m[1])) : max; }, 0);
}

/**
 * The pages to add to a wiki that already has `existing` files: decisions numbered after the last one there, and the links
 * between pages rewritten to match. A page that is already there is not touched and is reported in `skipped`.
 */
export function planExport(drafts: Drafts, existing: string[]): { write: Drafts; skipped: string[] } {
  const offset = lastDecisionNumber(existing);
  const renamed = new Map<string, string>();
  for (const f of Object.keys(drafts).sort()) {
    const m = /^decisions\/(\d{4})-(.+)$/.exec(f);
    if (m) renamed.set(f, `decisions/${pad(Number(m[1]) + offset)}-${m[2]}`);
  }
  const taken = new Set(existing.map(f => f.replace(/\\/g, '/')));
  const write: Drafts = {};
  const skipped: string[] = [];
  for (const [file, text] of Object.entries(drafts)) {
    const target = renamed.get(file) ?? file;
    if (taken.has(target)) { skipped.push(target); continue; }
    let body = text;
    for (const [from, to] of renamed) body = body.split(`(../${from})`).join(`(../${to})`);
    write[target] = body;
  }
  return { write, skipped };
}

// ---- on disk ---------------------------------------------------------------------------------------------------------

/** The files under `dir`, by path inside it (forward slashes). */
export function readDrafts(dir: string): Drafts {
  const out: Drafts = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.md')) out[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf-8');
    }
  };
  walk(dir);
  return out;
}

export function writeDrafts(dir: string, drafts: Drafts): void {
  for (const [file, text] of Object.entries(drafts)) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

export interface ExportReport { written: string[]; skipped: string[]; problems: string[]; wrote: boolean }

/**
 * Copies a workflow's drafted pages into the project's wiki. Without `write` it only reports. It refuses, writing nothing,
 * when the pages would break the wiki's own checks; it never overwrites a page that is there; and it refreshes the index.
 */
export function exportToWiki(o: { draftsDir: string; wikiDir: string; write: boolean }): ExportReport {
  const drafts = readDrafts(o.draftsDir);
  if (Object.keys(drafts).length === 0) return { written: [], skipped: [], problems: [`there are no drafted pages in ${o.draftsDir}`], wrote: false };
  if (!fs.existsSync(path.join(o.wikiDir, INDEX_FILE))) return { written: [], skipped: [], problems: [`there is no wiki at ${o.wikiDir} (copy templates/project/docs/wiki there first)`], wrote: false };
  const existing = readWiki(o.wikiDir);
  const { write, skipped } = planExport(drafts, Object.keys(existing));
  const merged = { ...existing, ...write };
  merged[INDEX_FILE] = updateIndex(existing[INDEX_FILE], merged);
  const exists = (rel: string): boolean => fs.existsSync(path.resolve(o.wikiDir, rel));
  const problems = checkWiki(merged, { exists }).filter(i => i.severity === 'error' && i.path in write).map(i => `${i.path}: ${i.message}`);
  const written = Object.keys(write).sort();
  if (!o.write || problems.length) return { written, skipped, problems, wrote: false };
  writeDrafts(o.wikiDir, write);
  fs.writeFileSync(path.join(o.wikiDir, INDEX_FILE), merged[INDEX_FILE]);
  return { written, skipped, problems, wrote: true };
}

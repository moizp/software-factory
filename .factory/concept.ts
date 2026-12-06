import { isApproval } from './plan';

/**
 * G1, the alignment stage: before the architect designs anything, an agent questions a person until both can say the same
 * thing about what is being built, then returns a one-page design concept that a person confirms. This module is the shape
 * of that concept, how a person reads it, and where the confirmation stands. Everything here is pure.
 */

export interface ConceptUser { who: string; today: string; instead: string }
export interface ConceptBehaviour { id: string; what: string; serves: string[] }
export interface ConceptPart { name: string; responsibility: string; interface: string }
export interface ConceptTerm { term: string; means: string; avoid?: string }
export interface ConceptRejected { option: string; why: string }
export interface ConceptChange { change: string; affects: string }
export interface ConceptQuestion { question: string; owner: string }

export interface DesignConcept {
  purpose: string;
  users: ConceptUser[];
  /** What the design delivers, each with an id (D1, D2 ...) the architect's plan cites. */
  behaviours: ConceptBehaviour[];
  parts: ConceptPart[];
  terms: ConceptTerm[];
  rejected: ConceptRejected[];
  risks: string[];
  /** Changes to people, roles, workflows or skills the design needs. Empty says none; the key itself must be present. */
  assumed_changes: ConceptChange[];
  /** What is still unknown, with an owner. Empty says nothing is open; the key itself must be present. */
  open_questions: ConceptQuestion[];
}

const MAX_TEXT = 300;
const MAX_PURPOSE = 500;
const MAX_ITEMS = 12;
const ID = /^D\d{1,2}$/;

const isString = (v: unknown): v is string => typeof v === 'string';
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

type Parsed = { ok: true; concept: DesignConcept } | { ok: false; error: string };

function text(v: unknown, where: string, min = 3, max = MAX_TEXT): { ok: true; value: string } | { ok: false; error: string } {
  if (!isString(v) || v.trim().length < min || v.length > max) return { ok: false, error: `${where} must be a string of ${min} to ${max} characters` };
  return { ok: true, value: v.trim() };
}

function list(raw: unknown, where: string, required: boolean): { ok: true; items: unknown[] } | { ok: false; error: string } {
  if (raw === undefined && !required) return { ok: true, items: [] };
  if (!Array.isArray(raw)) return { ok: false, error: `${where} must be a list${required ? ' (an empty list says there is none)' : ''}` };
  if (raw.length > MAX_ITEMS) return { ok: false, error: `${where} has more than ${MAX_ITEMS} entries; a person reads this on one page` };
  return { ok: true, items: raw };
}

/** Checks what the alignment agent sent. A bad concept is described precisely so the agent can fix it when asked again. */
export function parseConcept(raw: unknown, opts: { missionIds?: string[] } = {}): Parsed {
  if (!isRecord(raw)) return { ok: false, error: 'design_concept must be an object' };
  const purpose = text(raw.purpose, 'design_concept.purpose', 10, MAX_PURPOSE);
  if (!purpose.ok) return purpose;

  const fields = <T>(key: string, required: boolean, one: (e: Record<string, unknown>, where: string) => { ok: true; value: T } | { ok: false; error: string }, min = 0): { ok: true; items: T[] } | { ok: false; error: string } => {
    const l = list(raw[key], `design_concept.${key}`, required);
    if (!l.ok) return l;
    if (l.items.length < min) return { ok: false, error: `design_concept.${key} must have at least ${min} entr${min === 1 ? 'y' : 'ies'}` };
    const out: T[] = [];
    for (const [i, e] of l.items.entries()) {
      const where = `design_concept.${key}[${i}]`;
      if (!isRecord(e)) return { ok: false, error: `${where} must be an object` };
      const r = one(e, where);
      if (!r.ok) return r;
      out.push(r.value);
    }
    return { ok: true, items: out };
  };
  const pair = (e: Record<string, unknown>, where: string, a: string, b: string): { ok: true; a: string; b: string } | { ok: false; error: string } => {
    const x = text(e[a], `${where}.${a}`); if (!x.ok) return x;
    const y = text(e[b], `${where}.${b}`); if (!y.ok) return y;
    return { ok: true, a: x.value, b: y.value };
  };

  const users = fields<ConceptUser>('users', true, (e, w) => {
    const a = pair(e, w, 'who', 'today'); if (!a.ok) return a;
    const i = text(e.instead, `${w}.instead`); if (!i.ok) return i;
    return { ok: true, value: { who: a.a, today: a.b, instead: i.value } };
  }, 1);
  if (!users.ok) return users;

  const known = opts.missionIds ? new Set(opts.missionIds) : null;
  const seen = new Set<string>();
  const behaviours = fields<ConceptBehaviour>('behaviours', true, (e, w) => {
    if (!isString(e.id) || !ID.test(e.id)) return { ok: false, error: `${w}.id must look like D1, D2 ...` };
    if (seen.has(e.id)) return { ok: false, error: `${w}.id ${e.id} is used twice` };
    seen.add(e.id);
    const what = text(e.what, `${w}.what`); if (!what.ok) return what;
    let serves: string[] = [];
    if (e.serves !== undefined) {
      if (!Array.isArray(e.serves) || !e.serves.every(isString)) return { ok: false, error: `${w}.serves must be a list of behaviour change ids from the mission` };
      serves = [...new Set((e.serves as string[]).map(s => s.trim()))];
      const unknown = known ? serves.filter(s => !known.has(s)) : [];
      if (unknown.length) return { ok: false, error: `${w}.serves names ${unknown.join(', ')}, which ${unknown.length === 1 ? 'is' : 'are'} not in the mission (${[...known!].join(', ')})` };
    }
    return { ok: true, value: { id: e.id, what: what.value, serves } };
  }, 1);
  if (!behaviours.ok) return behaviours;

  const parts = fields<ConceptPart>('parts', true, (e, w) => {
    const a = pair(e, w, 'name', 'responsibility'); if (!a.ok) return a;
    const i = text(e.interface, `${w}.interface`); if (!i.ok) return i;
    return { ok: true, value: { name: a.a, responsibility: a.b, interface: i.value } };
  }, 1);
  if (!parts.ok) return parts;

  const terms = fields<ConceptTerm>('terms', true, (e, w) => {
    const a = pair(e, w, 'term', 'means'); if (!a.ok) return a;
    if (e.avoid !== undefined && !isString(e.avoid)) return { ok: false, error: `${w}.avoid must be a string` };
    return { ok: true, value: { term: a.a, means: a.b, ...(isString(e.avoid) && e.avoid.trim() ? { avoid: e.avoid.trim() } : {}) } };
  });
  if (!terms.ok) return terms;

  const rejected = fields<ConceptRejected>('rejected', true, (e, w) => {
    const a = pair(e, w, 'option', 'why'); if (!a.ok) return a;
    return { ok: true, value: { option: a.a, why: a.b } };
  });
  if (!rejected.ok) return rejected;

  const risksList = list(raw.risks, 'design_concept.risks', true);
  if (!risksList.ok) return risksList;
  const risks: string[] = [];
  for (const [i, r] of risksList.items.entries()) {
    const t = text(r, `design_concept.risks[${i}]`, 5);
    if (!t.ok) return t;
    risks.push(t.value);
  }

  const changes = fields<ConceptChange>('assumed_changes', true, (e, w) => {
    const a = pair(e, w, 'change', 'affects'); if (!a.ok) return a;
    return { ok: true, value: { change: a.a, affects: a.b } };
  });
  if (!changes.ok) return changes;

  const questions = fields<ConceptQuestion>('open_questions', true, (e, w) => {
    const a = pair(e, w, 'question', 'owner'); if (!a.ok) return a;
    return { ok: true, value: { question: a.a, owner: a.b } };
  });
  if (!questions.ok) return questions;

  return { ok: true, concept: {
    purpose: purpose.value, users: users.items, behaviours: behaviours.items, parts: parts.items, terms: terms.items,
    rejected: rejected.items, risks, assumed_changes: changes.items, open_questions: questions.items
  } };
}

/** The concept as a person reads it to confirm it: one page, cut at `maxChars` with a note, never mid-line. */
export function renderConceptSummary(c: DesignConcept, maxChars = 6000): string {
  const lines = [
    `Purpose: ${c.purpose}`,
    'Users:', ...c.users.map(u => `- ${u.who}: today ${u.today}; instead ${u.instead}`),
    'Behaviours the design delivers:', ...c.behaviours.map(b => `- ${b.id} ${b.what}${b.serves.length ? ` (serves ${b.serves.join(', ')})` : ''}`),
    'Parts:', ...c.parts.map(p => `- ${p.name}: ${p.responsibility} [${p.interface}]`),
    c.terms.length ? `Terms: ${c.terms.map(t => `${t.term} = ${t.means}${t.avoid ? ` (not ${t.avoid})` : ''}`).join('; ')}` : 'Terms: no new words',
    c.rejected.length ? `Rejected: ${c.rejected.map(r => `${r.option} (${r.why})`).join('; ')}` : 'Rejected: nothing was weighed and set aside',
    c.risks.length ? `Risks: ${c.risks.join('; ')}` : 'Risks: none named',
    c.assumed_changes.length ? `Assumed changes to how people work: ${c.assumed_changes.map(a => `${a.change} (affects ${a.affects})`).join('; ')}` : 'Assumed changes to how people work: none',
    c.open_questions.length ? `Still open: ${c.open_questions.map(q => `${q.question} (${q.owner})`).join('; ')}` : 'Still open: nothing'
  ];
  const notice = '\n(The rest of the concept is in the workflow state.)';
  let out = '';
  for (const line of lines) {
    if (out.length + line.length + 1 > maxChars - notice.length) return out + notice;
    out += (out ? '\n' : '') + line;
  }
  return out;
}

export const CONCEPT_INTENT = 'approve-concept';
export const CONCEPT_PHASE = 'alignment';

interface Exchange { phase: string; request: { intent: string }; answer?: { value: string }; consumed?: boolean }

export type ConceptReview = 'none' | 'pending' | 'approved' | 'changes';

/** Where the confirmation of the concept stands, read like `planReview`: the newest concept question decides. */
export function conceptReview(exchanges: Exchange[] | undefined): ConceptReview {
  const asked = (exchanges ?? []).filter(e => e.phase === CONCEPT_PHASE && e.request.intent === CONCEPT_INTENT);
  const last = asked[asked.length - 1];
  if (!last) return 'none';
  if (!last.answer) return 'pending';
  if (isApproval(last.answer.value)) return 'approved';
  return last.consumed ? 'none' : 'changes';
}

/** Marks the newest concept question as acted on. */
export function consumeConceptChanges<E extends Exchange>(exchanges: E[] | undefined): E[] | undefined {
  if (!exchanges) return exchanges;
  const index = exchanges.map(e => e.phase === CONCEPT_PHASE && e.request.intent === CONCEPT_INTENT).lastIndexOf(true);
  return exchanges.map((e, i) => (i === index ? { ...e, consumed: true } : e));
}

/** A small valid concept for mocks and tests. */
export function stubConcept(): DesignConcept {
  return {
    purpose: 'People can see and pay their invoices without asking us',
    users: [{ who: 'A customer who owes money', today: 'asks us by email for a copy', instead: 'opens a link and pays' }],
    behaviours: [{ id: 'D1', what: 'A customer opens an invoice from a link and pays it', serves: [] }],
    parts: [{ name: 'Invoice page', responsibility: 'Shows one invoice and takes payment', interface: 'GET /invoices/:token' }],
    terms: [],
    rejected: [{ option: 'Customer accounts', why: 'A link is enough for the first release' }],
    risks: ['Links can be forwarded to the wrong person'],
    assumed_changes: [],
    open_questions: []
  };
}

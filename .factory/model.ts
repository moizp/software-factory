import * as fs from 'fs';
import * as path from 'path';
import { languageFile, loadLanguage, stem, Term } from './language';
import { lookFeelFile } from './lookfeel';
import { hasTestFile } from './plan';
import type { ImplementationPlan, ModelChange } from './plan';
import { parsePage } from './wiki';

/**
 * A project's domain model (its small ontology): the things it is about, how they relate, which states they pass through,
 * what must always hold, which rules bind what the project may do or allow (who may do what, limits, retention), and which events say that something happened. It lives in the glossary page
 * (docs/wiki/glossary.md) under "## Model", so the vocabulary and the model are one document and one source of truth.
 * Every entity is a glossary term, so each word has one meaning. Only a page whose Status is "current" is used.
 *
 *   ### Entities
 *   | Entity | Key fields | Relations |
 *   | Invoice | number, total | belongs to one Customer; has many Line |
 *   ### States
 *   | Entity | States | Moves |
 *   | Invoice | draft, sent, paid | draft > sent; sent > paid |
 *   ### Invariants
 *   - I1: A sent Invoice's total never changes.
 *   ### Constraints
 *   - C1: Only staff of a Customer may void that Customer's Invoice.
 *   ### Events
 *   | Event | Happens when |
 *   | invoice.sent | An Invoice moves from draft to sent |
 *
 * Everything here is pure except `loadModel`.
 */

export const CARDINALITIES = ['zero or one', 'one', 'many'] as const;
export type Cardinality = (typeof CARDINALITIES)[number];

export interface Relation { verb: string; cardinality: Cardinality; target: string }
export interface Entity { name: string; fields: string[]; relations: Relation[] }
export interface Move { from: string; to: string }
export interface StateMachine { entity: string; states: string[]; moves: Move[] }
export interface Rule { id: string; text: string; entities: string[] }
export interface DomainEvent { name: string; when: string; entity: string }
export interface Model {
  entities: Entity[];
  states: StateMachine[];
  invariants: Rule[];
  constraints: Rule[];
  events: DomainEvent[];
}

export type ModelParse =
  | { ok: true; model: Model; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] };

export const MAX_ENTITIES = 30;
export const MAX_STATES = 12;
export const MAX_RULES = 40;
/** What agents are given at most, so a large model stays inside the context budget. */
export const AGENT_LIMITS = { entities: 30, rules: 20, events: 20 };
const RULE_TEXT = { min: 15, max: 240 };
const PLACEHOLDER = /<[^>\n]{1,100}>|\b(?:TODO|TBD|lorem ipsum)\b/i;

const strip = (md: string): string => md.replace(/<!--[\s\S]*?-->/g, '').replace(/```[\s\S]*?```/g, '');
const cells = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.replace(/\\\|/g, '|').trim());
const key = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const list = (s: string): string[] => s.split(/[,;]/).map(x => x.trim()).filter(Boolean);

/** The text of the "## Model" section, or null when the page has none. */
export function modelSection(md: string): string | null {
  const lines = strip(md).split(/\r?\n/);
  const start = lines.findIndex(l => /^##\s+model\b/i.test(l));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(l => /^##\s(?!#)/.test(l));
  return (end >= 0 ? rest.slice(0, end) : rest).join('\n');
}

/** The sub-section "### <name>" of the model section. */
function part(section: string, name: string): string | null {
  const lines = section.split('\n');
  const start = lines.findIndex(l => new RegExp(`^###\\s+${name}\\b`, 'i').test(l));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(l => /^###?\s/.test(l));
  return (end >= 0 ? rest.slice(0, end) : rest).join('\n');
}

/** Rows of the first table in `text` whose header has all `need` columns, with a column finder. */
function table(text: string | null, need: string[]): { rows: string[][]; col: (name: string) => number } | null {
  if (!text) return null;
  const tl = text.split('\n').filter(l => /^\s*\|/.test(l));
  for (let i = 0; i < tl.length - 1; i++) {
    const header = cells(tl[i]).map(key);
    if (need.every(n => header.includes(n)) && /^\s*\|?[\s:|-]+\|?\s*$/.test(tl[i + 1])) {
      return { rows: tl.slice(i + 2).map(cells), col: n => header.indexOf(n) };
    }
  }
  return null;
}

const mentions = (text: string, name: string): boolean => new RegExp(`(?<![A-Za-z0-9_])${escape(name)}(?:s|es)?(?![A-Za-z0-9_])`, 'i').test(text);

const RELATION = /^(.+?)\s+(zero or one|one|many)\s+(.+)$/i;
const MOVE = /^(.+?)\s*(?:>|→|->)\s*(.+)$/;
const EVENT = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/**
 * Reads the model. `terms` are the glossary's terms: every entity must be one. Errors mean agents must not be given the
 * model; warnings are advice.
 */
export function parseModel(md: string, terms: Term[]): ModelParse {
  const errors: string[] = [];
  const warnings: string[] = [];
  const section = modelSection(md);
  if (section === null) return { ok: false, errors: ['there is no "## Model" section'], warnings };

  const termKeys = new Map(terms.map(t => [stem(t.term), t]));
  const avoid = new Map<string, string>();
  for (const t of terms) for (const a of t.avoid) avoid.set(stem(a), t.term);

  // ---- entities
  const entities: Entity[] = [];
  const et = table(part(section, 'entities'), ['entity']);
  if (!et) errors.push('there is no "### Entities" table with an Entity column');
  else {
    const [iName, iFields, iRel] = [et.col('entity'), et.col('key fields'), et.col('relations')];
    const seen = new Set<string>();
    for (const row of et.rows) {
      const name = row[iName] ?? '';
      if (!name) continue;
      if (name.length > 60) { errors.push(`an entity name is longer than 60 characters ("${name.slice(0, 30)}")`); continue; }
      if (seen.has(stem(name))) { errors.push(`entity "${name}" is listed twice`); continue; }
      seen.add(stem(name));
      if (!termKeys.has(stem(name))) errors.push(`entity "${name}" is not a term in the glossary: add it under "## Terms" so it has one meaning`);
      if (avoid.has(stem(name))) errors.push(`entity "${name}" is a word the glossary says to avoid (use "${avoid.get(stem(name))}")`);
      const fields = iFields >= 0 ? list(row[iFields] ?? '') : [];
      if (fields.length === 0) warnings.push(`entity "${name}" lists no key fields: say which fields identify it and which others the rules need`);
      const relations: Relation[] = [];
      for (const piece of iRel >= 0 ? (row[iRel] ?? '').split(';').map(p => p.trim()).filter(Boolean) : []) {
        const m = RELATION.exec(piece);
        if (!m) { errors.push(`"${name}": the relation "${piece}" must read "<verb> one|many|zero or one <Entity>", for example "belongs to one Customer"`); continue; }
        relations.push({ verb: m[1].trim(), cardinality: m[2].toLowerCase() as Cardinality, target: m[3].trim() });
      }
      entities.push({ name, fields, relations });
    }
    if (entities.length === 0) errors.push('the model lists no entity');
    if (entities.length > MAX_ENTITIES) errors.push(`the model has ${entities.length} entities (limit ${MAX_ENTITIES}): one project, one model; keep what the rules and plans need`);
    const known = new Set(entities.map(e => stem(e.name)));
    for (const e of entities) {
      for (const r of e.relations) {
        if (!known.has(stem(r.target))) errors.push(`"${e.name}" ${r.verb} ${r.cardinality} "${r.target}", which is not an entity in the model`);
      }
    }
    if (entities.length > 1) {
      const linked = new Set<string>();
      for (const e of entities) for (const r of e.relations) { linked.add(stem(e.name)); linked.add(stem(r.target)); }
      for (const e of entities) if (!linked.has(stem(e.name))) warnings.push(`entity "${e.name}" has no relation to any other: if it stands alone that is fine, if not, say how it connects`);
    }
  }
  const entityKeys = new Set(entities.map(e => stem(e.name)));
  const entityNamed = (text: string): string[] => entities.filter(e => mentions(text, e.name)).map(e => e.name);

  // ---- states
  const states: StateMachine[] = [];
  const st = table(part(section, 'states'), ['entity', 'states']);
  if (st) {
    const [iEnt, iSt, iMv] = [st.col('entity'), st.col('states'), st.col('moves')];
    const seen = new Set<string>();
    for (const row of st.rows) {
      const entity = row[iEnt] ?? '';
      if (!entity) continue;
      if (!entityKeys.has(stem(entity))) { errors.push(`states are given for "${entity}", which is not an entity in the model`); continue; }
      if (seen.has(stem(entity))) { errors.push(`"${entity}" has two rows of states`); continue; }
      seen.add(stem(entity));
      const names = list(row[iSt] ?? '');
      if (new Set(names.map(key)).size !== names.length) errors.push(`"${entity}" lists a state twice`);
      if (names.length < 2) errors.push(`"${entity}" needs at least two states, found ${names.length}`);
      if (names.length > MAX_STATES) errors.push(`"${entity}" has ${names.length} states (limit ${MAX_STATES}): a long list is usually two things`);
      const moves: Move[] = [];
      for (const piece of iMv >= 0 ? (row[iMv] ?? '').split(';').map(p => p.trim()).filter(Boolean) : []) {
        const m = MOVE.exec(piece);
        if (!m) { errors.push(`"${entity}": the move "${piece}" must read "from > to"`); continue; }
        const [from, to] = [m[1].trim(), m[2].trim()];
        for (const s of [from, to]) if (!names.map(key).includes(key(s))) errors.push(`"${entity}": the move "${piece}" uses "${s}", which is not one of its states`);
        moves.push({ from, to });
      }
      if (names.length >= 2 && moves.length === 0) errors.push(`"${entity}" has states but no moves: say which moves are allowed (anything else is not)`);
      // the first state is the initial one; every other state should be reachable from it
      const reach = new Set<string>(names.length ? [key(names[0])] : []);
      for (let n = 0; n < names.length; n++) for (const m of moves) if (reach.has(key(m.from))) reach.add(key(m.to));
      const lost = names.filter(s => !reach.has(key(s)));
      if (lost.length) warnings.push(`"${entity}": ${lost.map(s => `"${s}"`).join(', ')} cannot be reached from "${names[0]}" (the first state is the starting one)`);
      states.push({ entity, states: names, moves });
    }
  }

  // ---- rules
  const rules = (name: string, prefix: string): Rule[] => {
    const text = part(section, name);
    const out: Rule[] = [];
    if (!text) return out;
    const ids = new Set<string>();
    for (const line of text.split('\n')) {
      const m = /^\s*[-*]\s+([A-Za-z]+\d+):\s*(.+)$/.exec(line);
      if (!m) continue;
      const [id, body] = [m[1].toUpperCase(), m[2].trim()];
      if (!id.startsWith(prefix)) { errors.push(`${id} under "${name}" must start with ${prefix} (for example ${prefix}1)`); continue; }
      if (ids.has(id)) { errors.push(`${id} is used twice`); continue; }
      ids.add(id);
      if (body.length < RULE_TEXT.min) errors.push(`${id} is too short to decide anything`);
      else if (body.length > RULE_TEXT.max) errors.push(`${id} is longer than ${RULE_TEXT.max} characters: one rule, said once`);
      const named = entityNamed(body);
      if (named.length === 0) errors.push(`${id} names no entity of the model, so nothing can be tested against it: say which thing it is about`);
      for (const w of body.split(/[^A-Za-z0-9_]+/).filter(Boolean)) {
        if (avoid.has(stem(w))) warnings.push(`${id} uses "${w}", a word the glossary says to avoid (use "${avoid.get(stem(w))}")`);
      }
      out.push({ id, text: body, entities: named });
    }
    if (out.length > MAX_RULES) errors.push(`${out.length} rules under "${name}" (limit ${MAX_RULES}): keep what a test could fail on`);
    return out;
  };
  const invariants = rules('invariants', 'I');
  const constraints = rules('constraints', 'C');
  if (invariants.length === 0) warnings.push('no invariants: a model with no "this must always hold" gives testers and the reviewer nothing to check');

  // ---- events
  const events: DomainEvent[] = [];
  const ev = table(part(section, 'events'), ['event']);
  if (ev) {
    const [iEv, iWhen] = [ev.col('event'), ev.col('happens when')];
    const seen = new Set<string>();
    for (const row of ev.rows) {
      const name = row[iEv] ?? '';
      if (!name) continue;
      if (!EVENT.test(name)) { errors.push(`event "${name}" must be lower case words joined by dots, starting with the entity: for example invoice.sent`); continue; }
      if (seen.has(name)) { errors.push(`event "${name}" is listed twice`); continue; }
      seen.add(name);
      const owner = entities.find(e => stem(e.name.toLowerCase().replace(/\s+/g, '-')) === stem(name.split('.')[0]));
      if (!owner) { errors.push(`event "${name}" starts with "${name.split('.')[0]}", which is not an entity in the model`); continue; }
      const when = (iWhen >= 0 ? row[iWhen] : '') ?? '';
      if (when.length < RULE_TEXT.min) errors.push(`event "${name}" does not say when it happens`);
      events.push({ name, when, entity: owner.name });
    }
  }

  if (PLACEHOLDER.test(section)) errors.push('the Model section still contains template placeholders (<...>, TODO or TBD)');

  const model: Model = { entities, states, invariants, constraints, events };
  return errors.length ? { ok: false, errors, warnings } : { ok: true, model, warnings };
}

// ---- for agents ------------------------------------------------------------------------------------------------------

/** What agents receive: compact lines, entities first, so the model fits a small part of the context. */
export function modelForAgents(m: Model): Record<string, unknown> {
  return {
    entities: m.entities.slice(0, AGENT_LIMITS.entities).map(e => ({
      entity: e.name,
      ...(e.fields.length ? { fields: e.fields } : {}),
      ...(e.relations.length ? { relations: e.relations.map(r => `${r.verb} ${r.cardinality} ${r.target}`) } : {})
    })),
    ...(m.states.length ? { states: m.states.map(s => ({ entity: s.entity, states: s.states, moves: s.moves.map(v => `${v.from} > ${v.to}`) })) } : {}),
    ...(m.invariants.length ? { invariants: m.invariants.slice(0, AGENT_LIMITS.rules).map(r => `${r.id}: ${r.text}`) } : {}),
    ...(m.constraints.length ? { constraints: m.constraints.slice(0, AGENT_LIMITS.rules).map(r => `${r.id}: ${r.text}`) } : {}),
    ...(m.events.length ? { events: m.events.slice(0, AGENT_LIMITS.events).map(e => `${e.name}: ${e.when}`) } : {})
  };
}

export function renderModelLine(m: Model): string {
  const n = (x: number, one: string, many = `${one}s`): string => `${x} ${x === 1 ? one : many}`;
  return [n(m.entities.length, 'entity', 'entities'), n(m.states.length, 'state machine'), n(m.invariants.length, 'invariant'), n(m.constraints.length, 'constraint'), n(m.events.length, 'event')].join(', ');
}

// ---- plans, tests and the reviewer ----------------------------------------------------------------------------------

export interface ModelTouch { entities: string[]; invariants: string[]; constraints: string[] }

/** What the approved plan says it touches in the model, across all phases. */
export function touchedByPlan(plan: ImplementationPlan): ModelTouch {
  const all = (pick: (p: ImplementationPlan['phases'][number]) => string[] | undefined): string[] => [...new Set(plan.phases.flatMap(p => pick(p) ?? []))];
  return { entities: all(p => p.entities), invariants: all(p => p.invariants), constraints: all(p => p.constraints) };
}

/**
 * The automation tester must say which test covers each invariant the plan touches. Returns problems in words the agent
 * can act on when asked again.
 */
export function invariantTestProblems(response: Record<string, unknown>, model: Model, touched: string[]): string[] {
  const raw = response.invariant_tests;
  if (!Array.isArray(raw)) {
    return [`invariant_tests is missing. The project has a domain model: return invariant_tests, a list of {"invariant": "I1", "test_file": the test that checks it} for ${touched.length ? `each invariant the plan touches (${touched.join(', ')})` : 'the invariants the plan touches (it touches none: return [])'}`];
  }
  const known = new Set(model.invariants.map(i => i.id));
  const problems: string[] = [];
  const covered = new Set<string>();
  raw.forEach((e, i) => {
    const r = e && typeof e === 'object' ? e as Record<string, unknown> : null;
    const id = typeof r?.invariant === 'string' ? r.invariant.trim().toUpperCase() : '';
    const file = typeof r?.test_file === 'string' ? r.test_file.trim() : '';
    if (!id || !known.has(id)) problems.push(`invariant_tests[${i}].invariant "${id || '?'}" is not an invariant of the model (${[...known].join(', ') || 'none'})`);
    else if (!file || !hasTestFile([file])) problems.push(`invariant_tests[${i}] (${id}) needs "test_file": the path of a test file (a name ending .test.ts or .spec.ts, or a file under tests/ or __tests__/)`);
    else covered.add(id);
  });
  const missing = touched.filter(id => !covered.has(id));
  if (missing.length) problems.push(`no test is named for ${missing.join(', ')}: the plan touches ${missing.length === 1 ? 'this invariant' : 'these invariants'}, so each needs an entry in invariant_tests`);
  return problems;
}

export interface ModelCheck {
  touched: ModelTouch;
  /** Invariants the plan touches that no valid invariant_tests entry names. */
  invariants_without_test: string[];
  /** What the plan asked a person to add to the model. */
  model_changes: ModelChange[];
}

/** Computed by the orchestrator for the reviewer, as planCheck is: what the plan touches and which invariants have a test. */
export function modelCheck(plan: ImplementationPlan, testerOutput: Record<string, unknown> | null | undefined): ModelCheck {
  const touched = touchedByPlan(plan);
  const named = new Set<string>();
  const list = testerOutput?.invariant_tests;
  if (Array.isArray(list)) {
    for (const e of list) {
      const r = e && typeof e === 'object' ? e as Record<string, unknown> : null;
      if (typeof r?.invariant === 'string' && typeof r.test_file === 'string' && hasTestFile([r.test_file])) named.add(r.invariant.trim().toUpperCase());
    }
  }
  return { touched, invariants_without_test: touched.invariants.filter(id => !named.has(id)), model_changes: plan.model_changes ?? [] };
}

// ---- whether a model is required -----------------------------------------------------------------------------------

export interface ModelRequirement { required: boolean; why: string }

/**
 * A project with a user-facing feature needs its model before work starts (decision 1 in docs/ONTOLOGY.md). Said in this
 * order: FACTORY_REQUIRE_MODEL (1 or 0) beats `require_model` in project.config.json, which beats the default, which is
 * required when the project has declared a look and feel (LOOKFEEL.md), because that is how a project says it has a UI.
 * A library or tool with no user-facing part is not required to have one.
 */
export function modelRequirement(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env, hasUi?: boolean): ModelRequirement {
  const flag = (env.FACTORY_REQUIRE_MODEL ?? '').trim().toLowerCase();
  if (/^(1|true)$/.test(flag)) return { required: true, why: 'FACTORY_REQUIRE_MODEL is on' };
  if (/^(0|false)$/.test(flag)) return { required: false, why: 'FACTORY_REQUIRE_MODEL is off' };
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(cwd, 'project.config.json'), 'utf-8')) as { require_model?: unknown };
    if (typeof cfg.require_model === 'boolean') return { required: cfg.require_model, why: `require_model is ${cfg.require_model} in project.config.json` };
  } catch { /* no config, or not readable: the default applies */ }
  const ui = hasUi ?? fs.existsSync(lookFeelFile(cwd, env));
  return ui
    ? { required: true, why: 'the project has a user-facing feature (it declares a look and feel); set require_model to false in project.config.json if it has none' }
    : { required: false, why: 'the project declares no look and feel, so it is treated as having no user-facing feature' };
}

// ---- loading ---------------------------------------------------------------------------------------------------------

export type ModelLoad =
  | { found: false; reason: 'no-file' | 'no-section' }
  | { found: true; file: string; skipped: string }
  | { found: true; file: string; result: ModelParse };

/** The model lives in the glossary page (override the page with FACTORY_LANGUAGE_FILE). */
export function modelFile(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  return languageFile(cwd, env);
}

/**
 * A page whose Status is not "current" is skipped with a reason. A model needs a usable glossary, because every entity
 * must be a term; when the glossary cannot be used, neither can the model.
 */
export function loadModel(file: string = modelFile()): ModelLoad {
  if (!fs.existsSync(file)) return { found: false, reason: 'no-file' };
  const md = fs.readFileSync(file, 'utf-8');
  if (modelSection(md) === null) return { found: false, reason: 'no-section' };
  const status = parsePage(file.split('/').pop() ?? file, md).status;
  if (status !== 'current') return { found: true, file, skipped: `its Status is "${status ?? 'missing'}", not "current"` };
  const lang = loadLanguage(file);
  if (!('result' in lang) || !lang.result.ok) {
    const why = 'result' in lang && !lang.result.ok ? lang.result.errors.join('; ') : 'it is not usable';
    return { found: true, file, result: { ok: false, errors: [`the glossary cannot be used, so the model cannot be checked against its terms: ${why}`], warnings: [] } };
  }
  return { found: true, file, result: parseModel(md, lang.result.terms) };
}

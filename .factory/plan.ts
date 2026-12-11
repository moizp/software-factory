import type { Mission } from './mission';
import { missionIds } from './mission';
import { VisualCheck, parseVisualChecks } from './evidence/checks';
import type { Model } from './model';
import { stem } from './language';

/**
 * The architect's implementation plan: ordered phases, each with the files it touches and the checks that show it is
 * done, split into automated (commands) and manual (things a person looks at). A person reviews this plan before
 * anything is built, and after the build the files that were produced are compared with it.
 * Everything here is pure: checking the shape, summarising for a person, and comparing with what was built.
 */

export interface PlanPhase {
  name: string;
  goal?: string;
  /** Behaviour change ids from the project's mission that this phase serves. May be empty for groundwork. */
  serves: string[];
  files: string[];
  automated_checks: string[];
  manual_checks: string[];
  /** What a person can run, see or query once the phase is done: a command, a page, a query. Absent means the plan did not say, and the approver is told. */
  try_it?: string;
  /** Ids (D1, D2 ...) of the design concept's behaviours this phase realizes. Present when the plan says; required somewhere when a concept exists. */
  realizes?: string[];
  /** Screens a change to the interface is photographed on, before and after. Absent when the phase touches no interface. */
  visual_checks?: VisualCheck[];
  /** Entities of the project's domain model this phase touches, by name. Present when the project has a model. */
  entities?: string[];
  /** Invariant ids (I1, I2 ...) of the domain model this phase touches. Present when the project has a model. */
  invariants?: string[];
  /** Constraint ids (C1, C2 ...) of the domain model this phase touches. */
  constraints?: string[];
}

/** A change to the domain model that the plan proposes. The plan does not make it: a person edits the glossary's model. */
export const MODEL_CHANGE_KINDS = ['entity', 'relation', 'state', 'invariant', 'constraint', 'event'] as const;
export interface ModelChange {
  kind: (typeof MODEL_CHANGE_KINDS)[number];
  /** The entity name, or the id (I3, C2) or event name being added or changed. */
  name: string;
  why: string;
}

/** A deep module: a small, stable interface in front of a complicated inside, with tests at the boundary. */
export interface PlanModule {
  name: string;
  purpose: string;
  /** The public surface: functions, endpoints, events. Few and stable. */
  interface: string[];
  /** What is hidden behind the interface and free to change. */
  hides: string;
  /** Tests that exercise the module through its interface only. */
  boundary_tests: string[];
  /**
   * "core": plain TypeScript that imports no framework and nothing from outside the project (shared code, framework
   * agnostic). "adapter": components, routes, stores, handlers and database access, which import the core.
   */
  layer?: 'core' | 'adapter';
}

/** An import from outside the project that the plan proposes, and why writing it in-house was not chosen. */
export interface NewDependency {
  name: string;
  why: string;
  own_alternative: string;
}

/** A change to people, roles, workflows, skills or protocols that the plan assumes will happen alongside the code. */
export interface AssumedChange {
  change: string;
  affects: string;
}

/** Refactoring, simplification or removal of duplication that would keep the system healthy. */
export interface Future {
  what: string;
  why: string;
}

export interface ImplementationPlan {
  phases: PlanPhase[];
  modules: PlanModule[];
  /** Empty means the plan assumes no change to how people work; the key itself must be present. */
  assumed_changes: AssumedChange[];
  /** Empty means no health work was seen; the key itself must be present. */
  futures: Future[];
  /** Packages the plan adds. Absent means the plan did not say; an empty list says it adds none. */
  new_dependencies?: NewDependency[];
  /** Additions or changes to the domain model the plan needs. A person sees them at plan approval and edits the model by pull request. */
  model_changes?: ModelChange[];
}

const MAX_PHASES = 12;
const MAX_FILES_PER_PHASE = 15;
const MAX_MODULES = 12;
const MAX_INTERFACE = 7;
const MIN_TEXT = 10;
const MAX_CHECKS_PER_LIST = 20;
const MAX_TEXT = 300;

type Parsed = { ok: true; plan: ImplementationPlan } | { ok: false; error: string };

const isString = (v: unknown): v is string => typeof v === 'string';
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** `./src//a.ts` becomes `src/a.ts`. Returns null for absolute paths or paths that climb out of the project. */
export function normalizePath(p: string): string | null {
  const t = p.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/{2,}/g, '/');
  if (!t || t.startsWith('/') || /^[A-Za-z]:/.test(t) || t.split('/').includes('..')) return null;
  return t;
}

function fileList(raw: unknown, where: string): { ok: true; files: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: `${where}.files must list at least one file` };
  if (raw.length > MAX_FILES_PER_PHASE) return { ok: false, error: `${where}.files has more than ${MAX_FILES_PER_PHASE} entries; split the phase` };
  const files: string[] = [];
  for (const entry of raw) {
    const path = isString(entry) ? entry : isRecord(entry) && isString(entry.path) ? entry.path : null;
    const clean = path === null ? null : normalizePath(path);
    if (clean === null) return { ok: false, error: `${where}.files entries must be relative paths inside the project (a string or {"path": ...}); got ${JSON.stringify(entry).slice(0, 80)}` };
    files.push(clean);
  }
  return { ok: true, files: [...new Set(files)] };
}

function checkList(raw: unknown, where: string): { ok: true; checks: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, checks: [] };
  if (!Array.isArray(raw) || raw.length > MAX_CHECKS_PER_LIST) return { ok: false, error: `${where} must be a list of at most ${MAX_CHECKS_PER_LIST} entries` };
  const checks: string[] = [];
  for (const entry of raw) {
    const text = isString(entry) ? entry : isRecord(entry) && isString(entry.command) ? entry.command : isRecord(entry) && isString(entry.description) ? entry.description : null;
    if (text === null || !text.trim() || text.length > MAX_TEXT) return { ok: false, error: `${where} entries must be non-empty strings of at most ${MAX_TEXT} characters` };
    checks.push(text.trim());
  }
  return { ok: true, checks };
}

/** Checks what the architect sent. A bad plan is described precisely so the agent can fix it when asked again. */
export function parsePlan(raw: unknown, opts: { mission?: Mission; model?: Model; conceptIds?: string[] } = {}): Parsed {
  if (!isRecord(raw)) return { ok: false, error: 'implementation_plan must be an object with a "phases" list' };
  const phases = raw.phases;
  if (!Array.isArray(phases) || phases.length === 0) return { ok: false, error: 'implementation_plan.phases must list at least one phase' };
  if (phases.length > MAX_PHASES) return { ok: false, error: `implementation_plan.phases has more than ${MAX_PHASES} phases; a person must be able to read it` };

  const modelChanges = parseModelChanges(raw.model_changes);
  if (!modelChanges.ok) return modelChanges;
  const out: PlanPhase[] = [];
  for (let i = 0; i < phases.length; i++) {
    const p = phases[i];
    const where = `implementation_plan.phases[${i}]`;
    if (!isRecord(p)) return { ok: false, error: `${where} must be an object` };
    if (!isString(p.name) || !p.name.trim() || p.name.length > MAX_TEXT) return { ok: false, error: `${where}.name must be a short non-empty string` };
    if (p.goal !== undefined && (!isString(p.goal) || p.goal.length > 1000)) return { ok: false, error: `${where}.goal must be a string of at most 1000 characters` };

    const files = fileList(p.files, where);
    if (!files.ok) return files;
    let serves: string[] = [];
    if (p.serves !== undefined) {
      if (!Array.isArray(p.serves) || !p.serves.every(isString)) return { ok: false, error: `${where}.serves must be a list of behaviour change ids from the mission` };
      serves = [...new Set((p.serves as string[]).map(s => s.trim()))];
      if (opts.mission) {
        const known = new Set(missionIds(opts.mission));
        const unknown = serves.filter(id => !known.has(id));
        if (unknown.length) return { ok: false, error: `${where}.serves names ${unknown.join(', ')}, which ${unknown.length === 1 ? 'is' : 'are'} not in the mission (${[...known].join(', ')})` };
      }
    }

    const automated = checkList(p.automated_checks, `${where}.automated_checks`);
    if (!automated.ok) return automated;
    const manual = checkList(p.manual_checks, `${where}.manual_checks`);
    if (!manual.ok) return manual;
    if (automated.checks.length === 0) {
      return { ok: false, error: `${where} needs at least one command in automated_checks: a step small enough to test is a step with a test, and a manual check alone cannot show it is done` };
    }
    if (p.try_it !== undefined && (!isString(p.try_it) || p.try_it.length > MAX_TEXT)) return { ok: false, error: `${where}.try_it must be a string of at most ${MAX_TEXT} characters: a command, a page or a query a person can use after the phase` };
    let realizes: string[] | undefined;
    if (p.realizes !== undefined) {
      if (!Array.isArray(p.realizes) || !p.realizes.every(isString)) return { ok: false, error: `${where}.realizes must be a list of the design concept's behaviour ids (D1, D2 ...)` };
      realizes = [...new Set((p.realizes as string[]).map(s => s.trim()))];
      if (opts.conceptIds) {
        const known = new Set(opts.conceptIds);
        const unknown = realizes.filter(id => !known.has(id));
        if (unknown.length) return { ok: false, error: `${where}.realizes names ${unknown.join(', ')}, which ${unknown.length === 1 ? 'is' : 'are'} not in the design concept (${[...known].join(', ')})` };
      }
    }
    const visual = parseVisualChecks(p.visual_checks, `${where}.visual_checks`);
    if (!visual.ok) return { ok: false, error: visual.error };
    const touched = modelTouch(p, where, opts.model, modelChanges.changes);
    if (!touched.ok) return touched;
    out.push({
      name: p.name.trim(),
      ...(isString(p.goal) && p.goal.trim() ? { goal: p.goal.trim() } : {}),
      serves,
      files: files.files,
      automated_checks: automated.checks,
      manual_checks: manual.checks,
      ...(isString(p.try_it) && p.try_it.trim() ? { try_it: p.try_it.trim() } : {}),
      ...(realizes && realizes.length ? { realizes } : {}),
      ...(visual.value.length ? { visual_checks: visual.value } : {}),
      ...touched.fields
    });
  }
  if (opts.conceptIds && opts.conceptIds.length > 0 && !out.some(ph => (ph.realizes ?? []).length > 0)) {
    return { ok: false, error: `no phase says which of the design concept's behaviours it realizes (${opts.conceptIds.join(', ')}): give each phase \`realizes\`, a list of those ids; the plan is cut from the concept a person confirmed` };
  }
  const modules = parseModules(raw.modules);
  if (!modules.ok) return modules;
  const assumedChanges = parseAssumedChanges(raw.assumed_changes);
  if (!assumedChanges.ok) return assumedChanges;
  const futures = parseFutures(raw.futures);
  if (!futures.ok) return futures;
  const deps = parseNewDependencies(raw.new_dependencies);
  if (!deps.ok) return deps;
  return {
    ok: true,
    plan: {
      phases: out, modules: modules.modules, assumed_changes: assumedChanges.changes, futures: futures.futures,
      ...(deps.deps ? { new_dependencies: deps.deps } : {}),
      ...(modelChanges.changes.length ? { model_changes: modelChanges.changes } : {})
    }
  };
}

const MAX_MODEL_CHANGES = 20;

function parseModelChanges(raw: unknown): { ok: true; changes: ModelChange[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, changes: [] };
  if (!Array.isArray(raw)) return { ok: false, error: `implementation_plan.model_changes must be a list of {"kind": ${MODEL_CHANGE_KINDS.join('|')}, "name", "why"} (leave it out when the plan needs no change to the domain model)` };
  if (raw.length > MAX_MODEL_CHANGES) return { ok: false, error: `implementation_plan.model_changes has more than ${MAX_MODEL_CHANGES} entries; a plan that needs that much change to the model should be split` };
  const changes: ModelChange[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (!isRecord(c) || !MODEL_CHANGE_KINDS.includes(c.kind as ModelChange['kind']) || !text(c.name) || !text(c.why, MIN_TEXT)) {
      return { ok: false, error: `implementation_plan.model_changes[${i}] must be {"kind": ${MODEL_CHANGE_KINDS.join('|')}, "name": the entity, id or event, "why": what the plan needs it for}` };
    }
    changes.push({ kind: c.kind as ModelChange['kind'], name: c.name.trim(), why: c.why.trim() });
  }
  return { ok: true, changes };
}

/**
 * What a phase says it touches in the domain model. With a model, `entities` and `invariants` must be present (empty for
 * groundwork) and name only things the model has, unless the plan proposes them under model_changes.
 */
function modelTouch(p: Record<string, unknown>, where: string, model: Model | undefined, proposed: ModelChange[]): { ok: true; fields: Partial<PlanPhase> } | { ok: false; error: string } {
  const fields: Partial<PlanPhase> = {};
  const lists: Array<['entities' | 'invariants' | 'constraints', boolean]> = [['entities', true], ['invariants', true], ['constraints', false]];
  const covered = new Set(proposed.map(c => stem(c.name)));
  for (const [key, required] of lists) {
    const raw = p[key];
    if (raw === undefined) {
      if (model && required) return { ok: false, error: `${where}.${key} is missing. The project has a domain model: list the ${key === 'entities' ? 'entities' : 'invariant ids (I1, I2 ...)'} this phase touches, or [] for groundwork that touches none` };
      continue;
    }
    if (!Array.isArray(raw) || !raw.every(isString)) return { ok: false, error: `${where}.${key} must be a list of ${key === 'entities' ? 'entity names' : `${key === 'invariants' ? 'invariant' : 'constraint'} ids`}` };
    const names = [...new Set((raw as string[]).map(s => s.trim()).filter(Boolean))];
    if (model) {
      const known = key === 'entities'
        ? new Map(model.entities.map(e => [stem(e.name), e.name]))
        : new Map((key === 'invariants' ? model.invariants : model.constraints).map(r => [stem(r.id), r.id]));
      const canonical: string[] = [];
      for (const n of names) {
        const hit = known.get(stem(n));
        if (hit) canonical.push(hit);
        else if (covered.has(stem(n))) canonical.push(n);
        else return { ok: false, error: `${where}.${key} names "${n}", which is not ${key === 'entities' ? 'an entity' : `${key === 'invariants' ? 'an invariant' : 'a constraint'}`} in the domain model (${[...known.values()].slice(0, 12).join(', ') || 'none'}). Use one that exists, or propose it under implementation_plan.model_changes for a person to decide` };
      }
      fields[key] = canonical;
    } else fields[key] = names;
  }
  return { ok: true, fields };
}

const MAX_NEW_DEPENDENCIES = 10;

function parseNewDependencies(raw: unknown): { ok: true; deps?: NewDependency[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw)) return { ok: false, error: 'implementation_plan.new_dependencies must be a list of {"name", "why", "own_alternative"} (an empty list says the plan adds none)' };
  if (raw.length > MAX_NEW_DEPENDENCIES) return { ok: false, error: `implementation_plan.new_dependencies has more than ${MAX_NEW_DEPENDENCIES} packages; write the small ones in-house` };
  const deps: NewDependency[] = [];
  for (let i = 0; i < raw.length; i++) {
    const d = raw[i];
    const where = `implementation_plan.new_dependencies[${i}]`;
    if (!isRecord(d) || !text(d.name) || !text(d.why, MIN_TEXT) || !text(d.own_alternative, MIN_TEXT)) {
      return { ok: false, error: `${where} must be {"name": the package, "why": what it gives that is not worth writing, "own_alternative": what writing it in-house would take and why that is the worse choice}` };
    }
    deps.push({ name: d.name.trim(), why: d.why.trim(), own_alternative: d.own_alternative.trim() });
  }
  return { ok: true, deps };
}

type Result<K extends string, T> = ({ ok: true } & Record<K, T>) | { ok: false; error: string };

const text = (v: unknown, min = 1): v is string => isString(v) && v.trim().length >= min && v.length <= MAX_TEXT;

function parseModules(raw: unknown): Result<'modules', PlanModule[]> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'implementation_plan.modules must list the modules the work is split into, each with a purpose, a small interface, what it hides and tests at its boundary' };
  }
  if (raw.length > MAX_MODULES) return { ok: false, error: `implementation_plan.modules has more than ${MAX_MODULES} modules; group them so a person can hold the design in their head` };
  const modules: PlanModule[] = [];
  const names = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const m = raw[i];
    const where = `implementation_plan.modules[${i}]`;
    if (!isRecord(m)) return { ok: false, error: `${where} must be an object` };
    if (!text(m.name)) return { ok: false, error: `${where}.name must be a short non-empty string` };
    if (names.has(m.name.trim().toLowerCase())) return { ok: false, error: `${where}.name "${m.name}" is used twice` };
    names.add(m.name.trim().toLowerCase());
    if (!text(m.purpose, MIN_TEXT)) return { ok: false, error: `${where}.purpose must say in a sentence what the module is for` };
    const api = Array.isArray(m.interface) ? m.interface : null;
    if (!api || api.length === 0 || !api.every(x => text(x))) return { ok: false, error: `${where}.interface must list the module's public surface as short strings` };
    if (api.length > MAX_INTERFACE) return { ok: false, error: `${where}.interface has ${api.length} entries; a deep module has at most ${MAX_INTERFACE}: narrow it or split the module` };
    if (!text(m.hides, MIN_TEXT)) return { ok: false, error: `${where}.hides must say what is kept inside the module, or it is a shallow wrapper` };
    const tests = Array.isArray(m.boundary_tests) ? m.boundary_tests : null;
    if (!tests || tests.length === 0 || !tests.every(x => text(x))) return { ok: false, error: `${where}.boundary_tests must list at least one test that exercises the module through its interface only` };
    if (m.layer !== undefined && m.layer !== 'core' && m.layer !== 'adapter') return { ok: false, error: `${where}.layer must be "core" (plain TypeScript, no framework) or "adapter" (components, routes, stores, handlers, database access)` };
    modules.push({
      name: m.name.trim(), purpose: m.purpose.trim(), interface: (api as string[]).map(x => x.trim()),
      hides: m.hides.trim(), boundary_tests: (tests as string[]).map(x => x.trim()),
      ...(m.layer ? { layer: m.layer as 'core' | 'adapter' } : {})
    });
  }
  return { ok: true, modules };
}

function parseAssumedChanges(raw: unknown): Result<'changes', AssumedChange[]> {
  if (!Array.isArray(raw)) return { ok: false, error: 'implementation_plan.assumed_changes must be a list of changes to people, roles, workflows, skills or protocols that this plan assumes (an empty list says it assumes none)' };
  const changes: AssumedChange[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (!isRecord(c) || !text(c.change, MIN_TEXT) || !text(c.affects)) return { ok: false, error: `implementation_plan.assumed_changes[${i}] must be {"change": what has to change, "affects": who or what it affects}` };
    changes.push({ change: c.change.trim(), affects: c.affects.trim() });
  }
  return { ok: true, changes };
}

function parseFutures(raw: unknown): Result<'futures', Future[]> {
  if (!Array.isArray(raw)) return { ok: false, error: 'implementation_plan.futures must be a list of refactoring, simplification or de-duplication work that would keep the system healthy (an empty list says none was seen)' };
  const futures: Future[] = [];
  for (let i = 0; i < raw.length; i++) {
    const f = raw[i];
    if (!isRecord(f) || !text(f.what, MIN_TEXT) || !text(f.why, MIN_TEXT)) return { ok: false, error: `implementation_plan.futures[${i}] must be {"what": the work, "why": what it keeps open}` };
    futures.push({ what: f.what.trim(), why: f.why.trim() });
  }
  return { ok: true, futures };
}

/** The layer a file belongs to by where it lives, or null when the path says nothing (shared code, config, docs). */
export function layerOf(file: string): 'data' | 'api' | 'ui' | null {
  const f = file.toLowerCase();
  if (/(^|\/)(prisma|migrations?|schema|db|database|models?|seeds?)(\/|\.|$)|\.sql$/.test(f)) return 'data';
  if (/\.(svelte|css|scss|vue|tsx|jsx)$|(^|\/)(components?|pages?|views?|styles?|ui)\//.test(f) || /\+page|\+layout/.test(f)) return 'ui';
  if (/(^|\/)(api|routes?|server|controllers?|services?|handlers?|endpoints?)(\/|\.|$)/.test(f)) return 'api';
  return null;
}

/**
 * A plan cut by layer (all the data, then all the API, then all the screens) leaves nothing a person can use until the
 * last phase. True when three or more phases each stay inside one layer and the plan covers at least two layers.
 */
export function isLayerByLayer(plan: ImplementationPlan): boolean {
  if (plan.phases.length < 3) return false;
  const layers = plan.phases.map(p => {
    const found = new Set(p.files.filter(f => !hasTestFile([f])).map(layerOf));
    return found.size === 1 && !found.has(null) ? [...found][0] : null;
  });
  return layers.every(l => l !== null) && new Set(layers).size >= 2;
}

const TEST_FILE = /(?:\.|_)(?:test|spec)\.[a-z]+$|(?:^|\/)(?:__tests__|tests?|spec)\//i;

/** Whether a phase's files include a test, so the plan can say which steps have no test file planned. */
export function hasTestFile(files: string[]): boolean {
  return files.some(f => TEST_FILE.test(f));
}

/** The plan as a person reads it: phases, files and checks. Cut at `maxChars` with a note, never mid-line. */
/** Every file the plan's phases list, once each. */
export function planFiles(plan: ImplementationPlan): string[] {
  return [...new Set(plan.phases.flatMap(p => p.files))];
}

/**
 * `overlaps` is what the notice board says about other runs on the plan's files: undefined when the board was not
 * consulted (no line), empty when it was and nobody else is on them.
 */
export function renderPlanSummary(plan: ImplementationPlan, maxChars = 6000, mission?: Mission, conceptIds?: string[], overlaps?: Array<{ run: string; paths: string[] }>): string {
  const lines: string[] = [];
  plan.phases.forEach((p, i) => {
    lines.push(`${i + 1}. **${p.name}**${p.goal ? `: ${p.goal}` : ''}`);
    if (conceptIds) lines.push(`   - Realizes: ${(p.realizes ?? []).length ? p.realizes!.join(', ') : 'no behaviour of the design concept directly'}`);
    if (mission) lines.push(`   - Serves: ${p.serves.length ? p.serves.join(', ') : 'no behaviour change directly (groundwork)'}`);
    if (p.entities || p.invariants || p.constraints) {
      const part = (label: string, v?: string[]): string => (v && v.length ? `${label} ${v.join(', ')}` : '');
      lines.push(`   - Model: ${[part('entities', p.entities), part('invariants', p.invariants), part('constraints', p.constraints)].filter(Boolean).join('; ') || 'touches no entity (groundwork)'}`);
    }
    lines.push(`   - Files (${p.files.length}): ${p.files.slice(0, 8).join(', ')}${p.files.length > 8 ? `, and ${p.files.length - 8} more` : ''}`);
    p.automated_checks.forEach(c => lines.push(`   - Automated: \`${c}\``));
    p.manual_checks.forEach(c => lines.push(`   - Manual: ${c}`));
    (p.visual_checks ?? []).forEach(v => lines.push(`   - Picture: ${v.path} at ${v.widths.join(', ')} px${v.state ? ` (${v.state})` : ''}, before and after`));
    lines.push(p.try_it ? `   - Try it: ${p.try_it}` : '   - Nothing a person can run, see or query is named for the end of this step');
    if (!hasTestFile(p.files)) lines.push('   - No test file is planned in this step');
  });
  if (isLayerByLayer(plan)) lines.push('Layer by layer: every phase stays inside one layer (data, API or screens), so nothing a person can use exists until the last one. Ask for phases that each end with something usable');
  lines.push(`Modules (${plan.modules.length}): ${plan.modules.map(m => `${m.name}${m.layer ? ` (${m.layer})` : ''} [${m.interface.join(', ')}]`).join('; ')}`);
  const core = plan.modules.filter(m => m.layer === 'core').length;
  const adapters = plan.modules.filter(m => m.layer === 'adapter').length;
  lines.push(core + adapters === 0
    ? 'Layers: no module says whether it is core (framework-free shared code) or adapter'
    : `Layers: ${core} core, ${adapters} adapter${plan.modules.length - core - adapters ? `, ${plan.modules.length - core - adapters} not stated` : ''}`);
  if (overlaps) lines.push(overlaps.length ? `Other runs on these files: ${overlaps.map(o => `run ${o.run} (${o.paths.slice(0, 3).join(', ')}${o.paths.length > 3 ? ', ...' : ''})`).join('; ')}. Agree who goes first, or say so, before this is built` : 'Other runs on these files: none on the notice board');
  lines.push(plan.new_dependencies === undefined
    ? 'New dependencies: not stated'
    : plan.new_dependencies.length
      ? `New dependencies: ${plan.new_dependencies.map(d => `${d.name} (${d.why}; in-house instead: ${d.own_alternative})`).join('; ')}`
      : 'New dependencies: none');
  lines.push(plan.assumed_changes.length
    ? `Assumed changes to how people work: ${plan.assumed_changes.map(c => `${c.change} (affects ${c.affects})`).join('; ')}`
    : 'Assumed changes to how people work: none');
  if (plan.model_changes?.length) {
    lines.push(`Model changes proposed (the plan does not make them; edit \`## Model\` in the glossary by pull request): ${plan.model_changes.map(c => `${c.kind} ${c.name} (${c.why})`).join('; ')}`);
  }
  lines.push(plan.futures.length ? `Futures proposed: ${plan.futures.map(f => `${f.what} (${f.why})`).join('; ')}` : 'Futures proposed: none');
  if (conceptIds && conceptIds.length) {
    const realized = new Set(plan.phases.flatMap(ph => ph.realizes ?? []));
    const left = conceptIds.filter(id => !realized.has(id));
    lines.push(left.length ? `Design concept: not realized by this plan: ${left.join(', ')}` : 'Design concept: every behaviour is realized by some phase');
  }
  if (mission) {
    const served = new Set(plan.phases.flatMap(ph => ph.serves));
    const left = missionIds(mission).filter(id => !served.has(id));
    lines.push(left.length ? `Mission: not served by this plan: ${left.join(', ')}` : 'Mission: every behaviour change is served by some phase');
  }
  const notice = '\n(The rest of the plan is in the workflow state.)';
  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > maxChars - notice.length) return text + notice;
    text += (text ? '\n' : '') + line;
  }
  return text;
}

const APPROVALS = ['approve', 'approved', 'yes', 'y', 'ok', 'okay', 'lgtm', 'looks good', 'go', 'go ahead'];

/** True when the answer to a plan question is a plain approval. Anything else is taken as a request for changes. */
export function isApproval(answer: string): boolean {
  return APPROVALS.includes(answer.trim().toLowerCase().replace(/[.!]+$/, ''));
}

export const PLAN_INTENT = 'approve-plan';
export const PLAN_PHASE = 'software-architect';

/** The minimum of an exchange this module needs; HumanExchange from human.ts fits. */
interface Exchange {
  phase: string;
  request: { intent: string };
  answer?: { value: string };
  consumed?: boolean;
}

export type PlanReview = 'none' | 'pending' | 'approved' | 'changes';

/**
 * Where the plan review stands, read from the questions asked so far. The newest plan question decides:
 * unanswered is pending; an approval means the current plan is approved (the architect is not run again after one);
 * changes asked for and not yet acted on is `changes`; changes already acted on means a new plan exists and needs a new question.
 */
export function planReview(exchanges: Exchange[] | undefined): PlanReview {
  const asked = (exchanges ?? []).filter(e => e.phase === PLAN_PHASE && e.request.intent === PLAN_INTENT);
  const last = asked[asked.length - 1];
  if (!last) return 'none';
  if (!last.answer) return 'pending';
  if (isApproval(last.answer.value)) return 'approved';
  return last.consumed ? 'none' : 'changes';
}

/** Marks the newest plan question as acted on. */
export function consumePlanChanges<E extends Exchange>(exchanges: E[] | undefined): E[] | undefined {
  if (!exchanges) return exchanges;
  const index = exchanges.map(e => e.phase === PLAN_PHASE && e.request.intent === PLAN_INTENT).lastIndexOf(true);
  return exchanges.map((e, i) => (i === index ? { ...e, consumed: true } : e));
}

export interface PlanDeviations {
  /** In the plan, not produced by any builder. */
  missing: string[];
  /** Produced, but not in the plan. */
  unplanned: string[];
}

/** Paths from the `generated_files` lists of builder outputs. Entries without a usable path are skipped. */
export function builtPaths(builderOutputs: Array<Record<string, unknown> | null | undefined>): string[] {
  const paths = new Set<string>();
  for (const out of builderOutputs) {
    const list = out && (out as Record<string, unknown>).generated_files;
    if (!Array.isArray(list)) continue;
    for (const f of list) {
      const raw = isString(f) ? f : isRecord(f) && isString(f.path) ? f.path : null;
      const clean = raw === null ? null : normalizePath(raw);
      if (clean) paths.add(clean);
    }
  }
  return [...paths].sort();
}

export function planDeviations(plan: ImplementationPlan, built: string[]): PlanDeviations {
  const planned = new Set(plan.phases.flatMap(p => p.files));
  const have = new Set(built);
  return {
    missing: [...planned].filter(f => !have.has(f)).sort(),
    unplanned: [...have].filter(f => !planned.has(f)).sort()
  };
}

export function renderDeviations(d: PlanDeviations, limit = 20): string {
  if (d.missing.length === 0 && d.unplanned.length === 0) return 'The built files match the plan.';
  const list = (label: string, files: string[]): string =>
    files.length === 0 ? '' : `${label} (${files.length}): ${files.slice(0, limit).join(', ')}${files.length > limit ? ', ...' : ''}`;
  return [list('Planned but not built', d.missing), list('Built but not in the plan', d.unplanned)].filter(Boolean).join('. ');
}

/** The commands to run after the build: every automated check in the plan, in order, without repeats. */
export function automatedChecks(plan: ImplementationPlan): string[] {
  return [...new Set(plan.phases.flatMap(p => p.automated_checks))];
}

/** A small valid plan for mocks and tests. */
export function stubPlan(): ImplementationPlan {
  return {
    phases: [{
      name: 'Skeleton',
      goal: 'The app starts and answers a health check',
      serves: [],
      files: ['src/server.ts'],
      automated_checks: ['npm test'],
      manual_checks: [],
      realizes: ['D1']
    }],
    modules: [{
      name: 'Server',
      purpose: 'Accepts requests and answers them',
      interface: ['GET /health'],
      hides: 'Routing, startup and shutdown',
      boundary_tests: ['GET /health returns 200']
    }],
    assumed_changes: [],
    futures: []
  };
}

import * as ts from 'typescript';
import type { Term } from './language';
import { stem } from './language';
import type { Model } from './model';

/**
 * O4: compares the core layer's TypeScript with the project's domain model. Narrow on purpose, so what it reports is
 * worth reading: state unions and enums (`InvoiceStatus`), transition tables (`invoiceTransitions`), event names
 * (`'invoice.sent'`), exported names that use a word the glossary says to avoid, and the key fields of an entity's type.
 * It reads text with the TypeScript parser and runs nothing. A state or a move the code has and the model does not is an
 * error (the code allows something nobody decided); the other findings are warnings.
 */

export interface CodeFinding {
  severity: 'error' | 'warning';
  rule: 'state-not-in-model' | 'move-not-in-model' | 'state-missing-in-code' | 'move-missing-in-code' | 'no-states-in-model' | 'event-not-in-model' | 'avoid-word' | 'field-missing';
  file: string;
  line: number;
  message: string;
}

export interface SourceFile { path: string; text: string }

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const words = (id: string): string[] => id.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[\s_-]+/).filter(Boolean);
const kebab = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, '-');

/** The entity a name like `InvoiceStatus` or `invoiceTransitions` is about, by its leading words. */
function entityOf(model: Model, name: string, suffix: RegExp): string | null {
  const m = suffix.exec(name);
  if (!m || m.index === 0) return null;
  const prefix = norm(name.slice(0, m.index));
  const hit = model.entities.find(e => norm(e.name) === prefix || stem(norm(e.name)) === stem(prefix));
  return hit ? hit.name : null;
}

const STATE_NAME = /(State|Status)$/;
const MOVES_NAME = /(Transitions|Moves)$/i;
const EVENT = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

const literalText = (n: ts.Node | undefined): string | null =>
  n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null;

/** String members of a union type `'a' | 'b'`, or null when it is anything else. */
function unionMembers(t: ts.TypeNode): string[] | null {
  if (ts.isParenthesizedTypeNode(t)) return unionMembers(t.type);
  if (ts.isLiteralTypeNode(t)) { const s = literalText(t.literal); return s === null ? null : [s]; }
  if (ts.isUnionTypeNode(t)) {
    const out: string[] = [];
    for (const x of t.types) { const m = unionMembers(x); if (!m) return null; out.push(...m); }
    return out;
  }
  return null;
}

/** Key and string-array pairs of an object literal such as `{ draft: ['sent'], sent: ['paid'] }`. */
function transitionPairs(o: ts.ObjectLiteralExpression): Array<{ from: string; to: string }> | null {
  const out: Array<{ from: string; to: string }> = [];
  for (const p of o.properties) {
    if (!ts.isPropertyAssignment(p)) return null;
    const from = ts.isIdentifier(p.name) ? p.name.text : literalText(p.name);
    if (from === null) return null;
    let init: ts.Expression = p.initializer;
    while (ts.isAsExpression(init) || ts.isParenthesizedExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
    if (!ts.isArrayLiteralExpression(init)) return null;
    for (const e of init.elements) { const to = literalText(e); if (to === null) return null; out.push({ from, to }); }
  }
  return out;
}

export function checkModelCode(model: Model, terms: Term[], files: SourceFile[]): CodeFinding[] {
  const out: CodeFinding[] = [];
  const add = (f: CodeFinding) => out.push(f);
  const avoid = new Map<string, string>();
  for (const t of terms) for (const a of t.avoid) if (!/\s/.test(a)) avoid.set(stem(a.toLowerCase()), t.term);
  const machine = (entity: string) => model.states.find(s => stem(s.entity.toLowerCase()) === stem(entity.toLowerCase()));
  const stateKeys = (entity: string): Set<string> => new Set((machine(entity)?.states ?? []).map(norm));
  const moveKeys = (entity: string): Set<string> => new Set((machine(entity)?.moves ?? []).map(m => `${norm(m.from)}>${norm(m.to)}`));
  const events = new Set(model.events.map(e => e.name));
  const entityPrefix = new Map(model.entities.map(e => [kebab(e.name), e.name]));

  const seenStates = new Map<string, Set<string>>();
  const seenMoves = new Map<string, Set<string>>();

  for (const file of files) {
    const sf = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true);

    const checkNames = (name: ts.Identifier | undefined, node: ts.Node, exported: boolean): void => {
      if (!name || !exported) return;
      for (const w of words(name.text)) {
        const owner = avoid.get(stem(w.toLowerCase()));
        if (owner) add({ severity: 'warning', rule: 'avoid-word', file: file.path, line: lineOf(sf, node), message: `"${name.text}" uses "${w}", a word the glossary says to avoid (use "${owner}")` });
      }
    };
    const isExported = (n: ts.Node): boolean => !!(ts.getCombinedModifierFlags(n as ts.Declaration) & ts.ModifierFlags.Export);

    const visit = (node: ts.Node): void => {
      // state unions and enums
      if (ts.isTypeAliasDeclaration(node)) {
        checkNames(node.name, node, isExported(node));
        const entity = entityOf(model, node.name.text, STATE_NAME);
        const members = entity ? unionMembers(node.type) : null;
        if (entity && members) recordStates(entity, members, node);
        else if (ts.isTypeLiteralNode(node.type)) recordFields(node.name.text, node.type.members, node);
      } else if (ts.isEnumDeclaration(node)) {
        checkNames(node.name, node, isExported(node));
        const entity = entityOf(model, node.name.text, STATE_NAME);
        if (entity) recordStates(entity, node.members.map(m => literalText((m as ts.EnumMember).initializer) ?? (ts.isIdentifier(m.name) ? m.name.text.toLowerCase() : '')).filter(Boolean), node);
      } else if (ts.isInterfaceDeclaration(node)) {
        checkNames(node.name, node, isExported(node));
        recordFields(node.name.text, node.members, node);
      } else if (ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node)) {
        checkNames(node.name, node, isExported(node));
        if (ts.isClassDeclaration(node) && node.name) recordFields(node.name.text, node.members, node);
      } else if (ts.isVariableStatement(node)) {
        for (const d of node.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) checkNames(d.name, d, isExported(node));
          const name = ts.isIdentifier(d.name) ? d.name.text : '';
          const entity = name && d.initializer ? entityOf(model, name, MOVES_NAME) ?? entityOf(model, name[0].toUpperCase() + name.slice(1), MOVES_NAME) : null;
          let init = d.initializer;
          while (init && (ts.isAsExpression(init) || ts.isParenthesizedExpression(init) || ts.isSatisfiesExpression(init))) init = init.expression;
          if (entity && init && ts.isObjectLiteralExpression(init)) {
            const pairs = transitionPairs(init);
            if (pairs) recordMoves(entity, pairs, d);
          }
        }
      } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const t = node.text;
        if (EVENT.test(t) && !events.has(t) && !(node.parent && ts.isImportDeclaration(node.parent))) {
          const owner = entityPrefix.get(t.split('.')[0]);
          if (owner) add({ severity: 'warning', rule: 'event-not-in-model', file: file.path, line: lineOf(sf, node), message: `the event "${t}" is about ${owner}, but the model has no such event (it has ${[...events].filter(e => e.startsWith(`${t.split('.')[0]}.`)).join(', ') || 'none for it'})` });
        }
      }
      ts.forEachChild(node, visit);
    };

    function recordStates(entity: string, members: string[], node: ts.Node): void {
      const set = seenStates.get(entity) ?? new Set<string>();
      members.forEach(m => set.add(norm(m)));
      seenStates.set(entity, set);
      const known = stateKeys(entity);
      if (!machine(entity)) {
        add({ severity: 'warning', rule: 'no-states-in-model', file: file.path, line: lineOf(sf, node), message: `the code lists states for ${entity} (${members.join(', ')}) but the model has none for it: add them under "### States" or remove the type` });
        return;
      }
      for (const m of members) if (!known.has(norm(m))) add({ severity: 'error', rule: 'state-not-in-model', file: file.path, line: lineOf(sf, node), message: `${entity} has the state "${m}" in code, but the model's states are ${machine(entity)!.states.join(', ')}: decide it in the model first` });
    }

    function recordMoves(entity: string, pairs: Array<{ from: string; to: string }>, node: ts.Node): void {
      const set = seenMoves.get(entity) ?? new Set<string>();
      pairs.forEach(p => set.add(`${norm(p.from)}>${norm(p.to)}`));
      seenMoves.set(entity, set);
      if (!machine(entity)) return;
      const known = moveKeys(entity);
      for (const p of pairs) {
        if (!known.has(`${norm(p.from)}>${norm(p.to)}`)) add({ severity: 'error', rule: 'move-not-in-model', file: file.path, line: lineOf(sf, node), message: `the code lets ${entity} move ${p.from} > ${p.to}, which the model does not allow (its moves: ${machine(entity)!.moves.map(m => `${m.from} > ${m.to}`).join('; ')})` });
      }
    }

    function recordFields(name: string, members: ts.NodeArray<ts.TypeElement | ts.ClassElement>, node: ts.Node): void {
      const entity = model.entities.find(e => norm(e.name) === norm(name));
      if (!entity || entity.fields.length === 0) return;
      const have = new Set<string>();
      for (const m of members) if ('name' in m && m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) have.add(norm(m.name.text));
      for (const f of entity.fields) if (!have.has(norm(f))) add({ severity: 'warning', rule: 'field-missing', file: file.path, line: lineOf(sf, node), message: `the model says ${entity.name} has the key field "${f}", but the type ${name} has no such property` });
    }

    visit(sf);
  }

  // what the model has and the code lacks, only for entities the code speaks about at all
  for (const [entity, states] of seenStates) {
    const m = machine(entity);
    if (!m) continue;
    const lacking = m.states.filter(s => !states.has(norm(s)));
    if (lacking.length) add({ severity: 'warning', rule: 'state-missing-in-code', file: '', line: 0, message: `the model gives ${entity} the states ${lacking.join(', ')}, which no state type in the code has` });
  }
  for (const [entity, moves] of seenMoves) {
    const m = machine(entity);
    if (!m) continue;
    const lacking = m.moves.filter(v => !moves.has(`${norm(v.from)}>${norm(v.to)}`));
    if (lacking.length) add({ severity: 'warning', rule: 'move-missing-in-code', file: '', line: 0, message: `the model allows ${entity} to move ${lacking.map(v => `${v.from} > ${v.to}`).join('; ')}, which the transition table in the code does not have` });
  }
  return out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1) || a.file.localeCompare(b.file) || a.line - b.line);
}

export function renderCodeFindings(findings: CodeFinding[], files: number): string {
  if (findings.length === 0) return `The core code agrees with the domain model (${files} file(s) read).`;
  return findings.map(f => `- ${f.severity}: ${f.file ? `${f.file}:${f.line} ` : ''}${f.message}`).join('\n');
}

import type { CodeFinding } from './model-code';

/**
 * O5: whether the domain model and the project have drifted apart. Weekly, a job runs this and keeps one issue open
 * while anything needs attention. Pure: the files are read by the caller.
 */

export interface DriftInput {
  /** What the model's page is: absent, a draft, unusable (with errors) or current. */
  model: { state: 'none' } | { state: 'draft'; reason: string } | { state: 'unusable'; errors: string[] } | { state: 'current'; verified?: string };
  /** Whether the project is required to have a model (modelRequirement). */
  required: boolean;
  requiredWhy: string;
  now: Date;
  staleDays: number;
  /** Findings from comparing the core code with the model; absent when there was no code to read. */
  code?: { findings: CodeFinding[]; files: number };
}

export interface DriftReport {
  attention: boolean;
  /** One short line per thing that needs a person. */
  items: string[];
  markdown: string;
}

const age = (verified: string, now: Date): number => Math.floor((now.getTime() - Date.parse(`${verified}T00:00:00Z`)) / 86_400_000);

export function driftReport(input: DriftInput): DriftReport {
  const items: string[] = [];
  const m = input.model;
  if (m.state === 'none') {
    if (input.required) items.push(`There is no domain model, and one is required because ${input.requiredWhy}. Run /ontology.`);
  } else if (m.state === 'draft') {
    if (input.required) items.push(`The domain model is not used (${m.reason}), and one is required because ${input.requiredWhy}.`);
  } else if (m.state === 'unusable') {
    items.push(`The domain model cannot be used: ${m.errors.slice(0, 3).join('; ')}${m.errors.length > 3 ? '; ...' : ''}`);
  } else {
    if (!m.verified) items.push('The glossary page has no "Last verified" date, so nobody can tell how old the model is.');
    else if (age(m.verified, input.now) > input.staleDays) items.push(`The model was last verified ${age(m.verified, input.now)} days ago (over ${input.staleDays}): check it with the people who know the domain, then update the date.`);
    const errors = input.code?.findings.filter(f => f.severity === 'error') ?? [];
    const warnings = input.code?.findings.filter(f => f.severity === 'warning') ?? [];
    if (errors.length) items.push(`${errors.length} thing(s) in the code the model does not allow: ${errors.slice(0, 3).map(f => f.message).join(' | ')}${errors.length > 3 ? ' | ...' : ''}`);
    if (warnings.length) items.push(`${warnings.length} difference(s) between the code and the model to read: ${warnings.slice(0, 3).map(f => f.message).join(' | ')}${warnings.length > 3 ? ' | ...' : ''}`);
  }
  const attention = items.length > 0;
  const lines = [attention ? '## The domain model and the project have drifted' : '## The domain model and the project agree'];
  if (attention) {
    lines.push(...items.map(i => `- ${i}`));
    lines.push('', 'Either the code or the model is behind. Change the code to match the model, or change the model in a pull request (any developer may open it, a person merges it; see `docs/ONTOLOGY.md`). `npm run model:code-check` lists every difference with its file and line.');
  } else if (m.state === 'current') {
    lines.push(`Nothing differs${input.code ? ` (${input.code.files} core file(s) read)` : ' (there is no core code to compare yet)'}.`);
  } else {
    lines.push('There is no domain model, and none is required.');
  }
  return { attention, items, markdown: lines.join('\n') };
}

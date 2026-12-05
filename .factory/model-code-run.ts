import * as fs from 'fs';
import * as path from 'path';
import { coreFiles, parseBoundaries } from './boundaries';
import { loadLanguage } from './language';
import { loadModel, modelFile } from './model';
import { CodeFinding, checkModelCode, renderCodeFindings } from './model-code';

/**
 * Compares a project's core code with its domain model (`npm run model:code-check`). One function so the command line and
 * change mode run the same check: `skipped` when there is nothing to compare, `invalid` when the model or the config
 * cannot be read, `done` with the findings otherwise. Reads the project's text and parses it; it never runs its code.
 */
export type ModelCodeRun =
  | { status: 'skipped'; message: string }
  | { status: 'invalid'; message: string }
  | { status: 'done'; findings: CodeFinding[]; files: number; message: string; failed: boolean };

export function runModelCodeCheck(root: string): ModelCodeRun {
  let config: Record<string, unknown> = {};
  const cfg = path.join(root, 'project.config.json');
  if (fs.existsSync(cfg)) { try { config = JSON.parse(fs.readFileSync(cfg, 'utf-8')); } catch { return { status: 'invalid', message: 'project.config.json is not valid JSON' }; } }
  const b = parseBoundaries(config.boundaries);
  if (!b.ok) return { status: 'invalid', message: b.error };

  const file = modelFile(root);
  const load = loadModel(file);
  if (!load.found || 'skipped' in load) return { status: 'skipped', message: `No current domain model in ${file}: nothing to compare the code with` };
  if (!load.result.ok) return { status: 'invalid', message: `The domain model cannot be used:\n${load.result.errors.map(e => `- ${e}`).join('\n')}` };
  const lang = loadLanguage(file);
  const terms = 'result' in lang && lang.result.ok ? lang.result.terms : [];

  const paths = coreFiles(root, b.value);
  if (paths.length === 0) return { status: 'skipped', message: `No core files match ${b.value.core.join(', ')}: nothing to check yet` };
  const findings = checkModelCode(load.result.model, terms, paths.map(p => ({ path: p, text: fs.readFileSync(path.join(root, p), 'utf-8') })));
  return { status: 'done', findings, files: paths.length, message: renderCodeFindings(findings, paths.length), failed: findings.some(f => f.severity === 'error') };
}

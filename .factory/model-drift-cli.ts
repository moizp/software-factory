#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import { coreFiles, parseBoundaries } from './boundaries';
import { loadLanguage } from './language';
import { loadModel, modelFile, modelRequirement } from './model';
import { checkModelCode } from './model-code';
import { driftReport } from './model-drift';
import { parsePage, staleDays } from './wiki';

// Usage: model-drift-cli [--markdown]   report whether the domain model and the project have drifted (exit 1 when something needs attention)
const root = process.cwd();
const file = modelFile(root);
const need = modelRequirement(root);
const load = loadModel(file);
let config: Record<string, unknown> = {};
try { config = JSON.parse(fs.readFileSync(path.join(root, 'project.config.json'), 'utf-8')); } catch { /* defaults */ }

let model: Parameters<typeof driftReport>[0]['model'];
let code: Parameters<typeof driftReport>[0]['code'];
if (!load.found) model = { state: 'none' };
else if ('skipped' in load) model = { state: 'draft', reason: load.skipped };
else if (!load.result.ok) model = { state: 'unusable', errors: load.result.errors };
else {
  model = { state: 'current', verified: parsePage(path.basename(file), fs.readFileSync(file, 'utf-8')).verified };
  const b = parseBoundaries(config.boundaries);
  if (b.ok) {
    const paths = coreFiles(root, b.value);
    if (paths.length) {
      const lang = loadLanguage(file);
      code = { files: paths.length, findings: checkModelCode(load.result.model, 'result' in lang && lang.result.ok ? lang.result.terms : [], paths.map(p => ({ path: p, text: fs.readFileSync(path.join(root, p), 'utf-8') }))) };
    }
  }
}
const report = driftReport({ model, required: need.required, requiredWhy: need.why, now: new Date(), staleDays: staleDays(), code });
console.log(process.argv.includes('--markdown') ? report.markdown : report.items.length ? report.items.map(i => `- ${i}`).join('\n') : 'The domain model and the project agree.');
process.exit(report.attention ? 1 : 0);

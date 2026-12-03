#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import { coreFiles, parseBoundaries } from './boundaries';
import { loadLanguage } from './language';
import { loadModel, modelFile } from './model';
import { checkModelCode, renderCodeFindings } from './model-code';

// Usage: model-code-cli [--json]   compare the core layer's code with the domain model (exit 1 when the code allows what the model does not)
// The core is found as for boundaries:check ("boundaries.core" in project.config.json, default src/lib/core/**).
const root = process.cwd();
let config: Record<string, unknown> = {};
const cfg = path.join(root, 'project.config.json');
if (fs.existsSync(cfg)) { try { config = JSON.parse(fs.readFileSync(cfg, 'utf-8')); } catch { console.error('project.config.json is not valid JSON'); process.exit(2); } }
const b = parseBoundaries(config.boundaries);
if (!b.ok) { console.error(b.error); process.exit(2); }

const file = modelFile(root);
const load = loadModel(file);
if (!load.found || 'skipped' in load) { console.log(`No current domain model in ${file}: nothing to compare the code with`); process.exit(0); }
if (!load.result.ok) { console.error(`The domain model cannot be used:\n${load.result.errors.map(e => `- ${e}`).join('\n')}`); process.exit(2); }
const lang = loadLanguage(file);
const terms = 'result' in lang && lang.result.ok ? lang.result.terms : [];

const paths = coreFiles(root, b.value);
if (paths.length === 0) { console.log(`No core files match ${b.value.core.join(', ')}: nothing to check yet`); process.exit(0); }
const findings = checkModelCode(load.result.model, terms, paths.map(p => ({ path: p, text: fs.readFileSync(path.join(root, p), 'utf-8') })));
if (process.argv.includes('--json')) console.log(JSON.stringify(findings, null, 2));
else console.log(renderCodeFindings(findings, paths.length));
process.exit(findings.some(f => f.severity === 'error') ? 1 : 0);

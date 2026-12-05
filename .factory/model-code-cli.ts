#!/usr/bin/env node
import { runModelCodeCheck } from './model-code-run';

// Usage: model-code-cli [--json]   compare the core layer's code with the domain model (exit 1 when the code allows what the model does not)
// The core is found as for boundaries:check ("boundaries.core" in project.config.json, default src/lib/core/**).
const run = runModelCodeCheck(process.cwd());
if (run.status === 'invalid') { console.error(run.message); process.exit(2); }
if (run.status === 'skipped') { console.log(run.message); process.exit(0); }
if (process.argv.includes('--json')) console.log(JSON.stringify(run.findings, null, 2));
else console.log(run.message);
process.exit(run.failed ? 1 : 0);

#!/usr/bin/env node
import * as path from 'path';
import { loadModel, modelFile, modelForAgents, renderModelLine } from './model';

// Usage: model-cli check [path] [--json]   check the glossary page's "## Model" section (exit 1 when it cannot be used)
const [cmd, ...rest] = process.argv.slice(2);

if (cmd === 'check') {
  const args = rest.filter(a => a !== '--json');
  const file = args[0] ? path.resolve(args[0]) : modelFile();
  const load = loadModel(file);
  if (!load.found) {
    console.error(load.reason === 'no-file'
      ? `No glossary page at ${file}. Start from templates/project/docs/wiki/glossary.md, then run /ontology (see .claude/skills/ontology.md).`
      : `${file} has no "## Model" section. Run /ontology, or copy the Model section from templates/project/docs/wiki/glossary.md.`);
    process.exit(1);
  }
  if ('skipped' in load) {
    console.log(`${file}: the model is not used by the agents, ${load.skipped}. Set Status to current once the model is right.`);
    process.exit(0);
  }
  if (!load.result.ok) {
    console.error(`${file} cannot be used:`);
    load.result.errors.forEach(e => console.error(`- error: ${e}`));
    load.result.warnings.forEach(w => console.error(`- advice: ${w}`));
    process.exit(1);
  }
  if (rest.includes('--json')) console.log(JSON.stringify(modelForAgents(load.result.model), null, 2));
  else {
    console.log(`${file}: ${renderModelLine(load.result.model)}`);
    load.result.warnings.forEach(w => console.log(`- advice: ${w}`));
  }
} else {
  console.error('Usage: model-cli check [path] [--json]');
  process.exit(2);
}

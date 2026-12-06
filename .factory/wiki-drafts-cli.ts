#!/usr/bin/env node
import { exportToWiki } from './wiki-drafts';
import { wikiDraftsDir } from './paths';
import { wikiDir } from './wiki';

// Usage: wiki-drafts-cli <workflow id> [--write]
// Copies the wiki pages a workflow's alignment stage drafted (its dialogue and decisions, all `Status: draft`) into the
// project's wiki. Without --write it lists what it would add. Review the pages in a pull request before marking any current.
const [id, ...rest] = process.argv.slice(2);
if (!id || id.startsWith('--')) { console.error('usage: wiki-drafts <workflow id> [--write]'); process.exit(2); }
const report = exportToWiki({ draftsDir: wikiDraftsDir(id), wikiDir: wikiDir(), write: rest.includes('--write') });
for (const f of report.written) console.log(`${report.wrote ? 'wrote' : 'would write'} ${f}`);
for (const f of report.skipped) console.log(`skipped ${f}: already there`);
for (const p of report.problems) console.error(`problem: ${p}`);
if (report.problems.length) process.exit(1);
if (!report.wrote) console.log('Nothing written. Run again with --write to add these pages as drafts.');
else console.log('Review them in a pull request; run npm run wiki:check.');

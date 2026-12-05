#!/usr/bin/env node
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { claudeBuilder, installDependencies } from './change/builder';
import { approveChange, buildChange, planChange, runPaths } from './change/command';
import { modelCodeGate } from './change/checks';
import { RESEARCH_TOOLS } from './change/research';
import { renderReviewNote, reviewChange } from './change/review';
import { phaseGates } from './change/run';
import { MODEL_CREDENTIALS, detectSandbox, scrubbedEnv, wrapCommand } from './change/sandbox';
import { loadIdentity } from './change/worktree';
import { loadPolicy } from './policy-engine';
import { ApiRunner, CliRunner } from './review/runners';
import { Runner } from './review/types';

/**
 * `factory change`: change existing code for real, in three steps that a person directs (docs/CHANGE-MODE.md).
 *
 *   plan "<request>"   research (read only) and a plan, in a worktree          -> read the plan
 *   approve <id>       records the plan you read                               -> only that plan is built
 *   build <id>         builds it phase by phase (the project's checks and, with a domain model, model:code-check after each),
 *                      reviews the real diff and opens a draft pull request  -> review and merge it yourself
 *   status <id>        what is on disk for the run
 *
 * Needs bubblewrap (or FACTORY_SANDBOX=external inside a disposable environment), CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY
 * for the model, `git_identity` in project.config.json, and GITHUB_TOKEN to open the pull request.
 */

const USAGE = 'usage: change plan "<request>" | plan --file <path> | approve <id> | build <id> [--max-tokens N] | status <id>';
const repoDir = process.cwd();

const homes: string[] = [];
process.on('exit', () => { for (const h of homes) fs.rmSync(h, { recursive: true, force: true }); });
const confined = new Map<string, ReturnType<typeof confine>>();
const confinement = (worktree: string) => confined.get(worktree) ?? (confined.set(worktree, confine(worktree)), confined.get(worktree)!);

function confine(worktree: string) {
  const sandbox = detectSandbox();
  if (sandbox.mode === 'none') throw new Error(`no sandbox, so no builder: ${sandbox.reason}`);
  const credentials = MODEL_CREDENTIALS.filter(c => process.env[c]);
  if (credentials.length === 0) throw new Error(`no model credential: set ${MODEL_CREDENTIALS.join(' or ')}`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-home-'));
  homes.push(home);
  const withModel = scrubbedEnv(process.env, { home, credentials }).env;
  const gateEnv = scrubbedEnv(process.env, { home }).env;
  const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return p; } };
  const claudeBin = real(execFileSync('which', ['claude'], { encoding: 'utf-8' }).trim());
  const readOnly = [...new Set([path.dirname(path.dirname(claudeBin)), path.dirname(path.dirname(real(process.execPath)))])].filter(d => d !== '/' && d !== '/usr');
  const wrap = (env: Record<string, string>) => (argv: { file: string; args: string[] }) => wrapCommand(sandbox, { worktree, home, env, readOnly, file: argv.file, args: argv.args });
  const model = (tools?: string[]) => claudeBuilder({ sandbox, worktree, home, env: withModel, readOnly, tools });
  return { sandbox, home, gateEnv, readOnly, wrap, model };
}

function githubRepo(): { owner: string; repo: string } {
  const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repoDir, encoding: 'utf-8' }).trim();
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url);
  if (!m) throw new Error(`origin (${url}) is not a github.com repository`);
  return { owner: m[1], repo: m[2] };
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2);
  const flag = (name: string): string | undefined => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };

  if (cmd === 'plan') {
    const file = flag('file');
    const issue = file ? fs.readFileSync(file, 'utf-8') : rest.filter(a => !a.startsWith('--')).join(' ');
    if (!issue.trim()) { console.error(USAGE); return 2; }
    const r = await planChange({
      repoDir, issue,
      ask: async (prompt, wt) => confinement(wt.dir).model(RESEARCH_TOOLS)(prompt)
    });
    console.log(`${r.summary}\n\nRun ${r.id}. Read the plan, then: change approve ${r.id}`);
    return 0;
  }
  if (cmd === 'approve' && rest[0]) {
    const a = approveChange({ repoDir, storeDir: runPaths(repoDir, rest[0]).storeDir });
    console.log(`${a.summary}\n\nApproved plan ${a.planSha256.slice(0, 12)}. Next: change build ${rest[0]}`);
    return 0;
  }
  if (cmd === 'build' && rest[0]) {
    const paths = runPaths(repoDir, rest[0]);
    const tree = JSON.parse(fs.readFileSync(path.join(paths.storeDir, 'worktree.json'), 'utf-8')) as { dir: string };
    const c = confinement(tree.dir);
    const maxTokens = flag('max-tokens') ? Number(flag('max-tokens')) : undefined;
    const out = await buildChange({
      repoDir, storeDir: paths.storeDir, identity: loadIdentity(repoDir), repo: githubRepo(), token: process.env.GITHUB_TOKEN, maxTokens,
      build: async prompt => ({ usage: (await c.model()(prompt)).usage }),
      gates: phaseGates({ worktree: tree.dir, env: c.gateEnv, wrap: c.wrap(c.gateEnv) }, [modelCodeGate]),
      review: async ({ wt, result, title, body }) => {
        const runner: Runner | null = process.env.CLAUDE_CODE_OAUTH_TOKEN ? new CliRunner() : process.env.ANTHROPIC_API_KEY ? new ApiRunner(process.env.ANTHROPIC_API_KEY) : null;
        const full = await reviewChange({ wt, result, title, body, policy: loadPolicy(wt.baseRef, repoDir), promptsDir: path.join(__dirname, '..', 'templates', 'ai-review', 'prompts'), runner });
        return { note: renderReviewNote(full), full };
      },
      install: wt => installDependencies({ worktree: wt.dir, env: c.gateEnv, wrap: c.wrap(c.gateEnv) }),
      onPhase: e => console.log(`phase ${e.index + 1}/${e.of} ${e.phase}${e.outcome ? `: ${e.outcome.status}` : ''}`)
    });
    if (out.status === 'published') { console.log(`Draft pull request: ${out.published.url}`); return 0; }
    if (out.status === 'not-published') { console.error(out.problem.reason); return 1; }
    if (out.status === 'stopped') { console.error(`Stopped in "${out.result.stopped?.phase}": ${out.result.stopped?.reason}. The worktree is ${tree.dir}.`); return 1; }
    console.error(out.reason);
    return 1;
  }
  if (cmd === 'status' && rest[0]) {
    const dir = runPaths(repoDir, rest[0]).storeDir;
    if (!fs.existsSync(dir)) { console.error(`no run ${rest[0]}`); return 1; }
    const has = (f: string): string => (fs.existsSync(path.join(dir, f)) ? 'yes' : 'no');
    console.log(`Run ${rest[0]}: plan ${has('plan.json')}, approved ${has('approval.json')}, built ${has('result.json')}, published ${has('publish.json')}`);
    return 0;
  }
  console.error(USAGE);
  return 2;
}

main().then(code => process.exit(code), e => { console.error((e as Error).message); process.exit(1); });

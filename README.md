# Software Factory

A multi-agent workflow that turns a project brief into reviewed plans, specifications and file lists (writing the code into a branch and opening a pull request is planned, not built), plus the working practices (trunk-based flow, merge policy, Kanban limits, AI review) that keep agent-written code safe to merge.

The factory follows five principles, written with where each is enforced and what is not yet in `.claude/skills/principles.md`: people direct and agents execute; architectural integrity (deep modules, features and futures); shared understanding (grill, a ubiquitous language, assumed changes made visible); tight feedback loops (small steps, a living wiki); and value over superficial metrics.

Three parts, usable on their own:

| Part | What it does | Where |
|---|---|---|
| **Pipeline** | Runs specialised agents in order, validates every hand-off, resumes after failures | `.factory/`, `.claude/agents/` |
| **Governance** | Decides what an agent may merge and what needs a human; caps work in progress | `.factory/policy.json`, `.factory/board.json`, `.github/workflows/` |
| **Verification** | Independent AI review and PR text checks on every pull request | `.factory/review/`, `.factory/gate/`, `templates/ai-review/` |

## Status

Be clear about what is proven.

| Area | State |
|---|---|
| Pipeline engine (stages, contracts, retry, token budget, `--until`) | Works. Covered by tests with a mock agent invoker. **No full run with the real model has been done yet.** |
| Agents run by the pipeline | product-manager, analyzer, software-architect, backend-engineer, frontend-engineer, infrastructure-engineer, automation-tester, e2e-tester, reviewer, customer-support |
| Agents described but not run | mcp-configurator, platform-architect, ui-designer (see `docs/FACTORY_GAP_ANALYSIS.md`) |
| Merge policy, WIP guard, board sync | Works, used on this repo's own PRs |
| PR text check (`pr-lint.yml`) | Works. Runs on every PR; superseded runs are cancelled by a concurrency group |
| AI review code (`.factory/review/`) | Built and unit-tested. **Never run in GitHub Actions or against the live API.** Setup below is how to test it |
| Changing existing code (change mode), writing code into worktrees, draft PR creation | Not built. A spike was run, not merged, and archived as `docs/archive/phase2-spike.patch` (see F6 and T1 in `docs/NEXT-CAPABILITIES.md`) |
| What is built next (review loop, feedback-driven flow, change mode) | Planned in [docs/NEXT-CAPABILITIES.md](docs/NEXT-CAPABILITIES.md): milestones M0 to M5 with a check for each capability |
| Cloud lanes (Actions, Oracle VM, Buddy.works) | All five slices are merged and unit-tested: router, `route.yml`, `agent-job.yml`, Oracle runner scripts, Buddy burst lane, daily `sweep.yml`. **None has run for real yet.** See [Cloud lanes](#cloud-lanes-running-agents-off-your-machine) |

## How it fits together

```
brief (local command, or an issue labelled agent:ready → route.yml picks a lane)
  ▼
PIPELINE (claude -p, one agent per stage; local, hosted Actions, Oracle runner or Buddy)
requirements → analysis → architecture → build ×3 parallel → test → e2e → review → docs
        each stage: JSON envelope validated, invalid = stop, `factory retry` resumes
  ▼
today: JSON artifacts, a result comment on the issue, and the run's state as a workflow artifact
planned (F6, T1): code written in a worktree, a branch, and a pull request into main
  ▼
VERIFICATION of a pull request (GitHub Actions, no PR code runs with secrets)
  ├─ policy-check   labels policy:auto or policy:manual from .factory/policy.json (read from main)
  ├─ pr-lint        title, body, commits: attribution fails, AI tells warn, evidence by risk tier
  ├─ factory-test   build + tests
  └─ ai-review      risk tier R0-R3, grounded findings only, review-result.json   (template, see setup)
  ▼
policy:auto  ──▶ may merge when required checks pass
policy:manual ─▶ a human merges
```

Rules the flow enforces: `main` is the only long-lived branch, short-lived `feature/*`, `fix/*`, `enhancement/*`, `chore/*` branches, **merge commits only**, single-line conventional commits, **no AI attribution** in commits or PRs, and agents never approve a PR or edit `.factory/policy.json` expecting it to apply to their own PR.

## Quick start: run the pipeline locally

Needs Node 24 (the only supported version; `.nvmrc` pins it) and the `claude` CLI logged in. Runs use your Claude plan (default model `claude-sonnet-5-5`, effort `medium`). The full walk-through, with the result to expect at each step, is [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md).

```bash
git clone https://github.com/moizp/software-factory && cd software-factory
npm install
npm run verify -- --quick                                    # no model calls; writes verify-report.md to paste into a session

# cheap first run: stop after one agent, then continue
npm run factory:start -- "A todo app with user accounts" --until software-architect
npm run factory:list
npm run factory:retry <workflow-id>                          # resume; validated stages are kept
```

`npm run verify` checks the environment, the agent contracts, your declarations and the merge policy, and runs the whole pipeline with a model-free agent (plan approval, repair, retry, questions, token cap). `--live` adds the real product manager (a few tokens), `--github` checks the repository's labels, workflows and secret names through `gh`. `npm run validate-setup` is the separate check for MCP credentials.

**Declare the project's mission first.** Copy `templates/project/MISSION.md` to the project root, or run `/mission` in Claude Code to be interviewed, and check it with `npm run mission:check`. It states what you aim to achieve together with your users and the behaviour changes you expect in them (`BC1`, `BC2`, ...). The product manager must tie every feature to a behaviour change or mark it out of mission, the architect's plan shows which ones it serves, and the reviewer flags drift. Without a `MISSION.md` the pipeline runs but adds a note; `FACTORY_REQUIRE_MISSION=1` makes it a requirement. Guide: `.claude/skills/mission.md`.

**Then decide the character.** After the mission, run `/character` (an interview that shortlists from twelve archetypes, from Innocent to Creator, by the feelings you choose) or copy `templates/project/CHARACTER.md`, and check it with `npm run character:check`. Look and feel decides how the product looks and sounds; character decides how it behaves, above all when the person makes a mistake, the product fails, or it has to say no. It holds traits ("calm, not cautious"), values ("clarity over cleverness"), the relationship, seven moments and boundaries, and is checked against the mission. The frontend engineer must say how its work follows it, customer support writes as it would, and the reviewer checks both. Guide: `.claude/skills/character.md`.

**Then decide the look, feel and tone.** After the mission and the character, run `/lookfeel` (an interview that shortlists from 34 design languages, from Wabi-Sabi to Biomorphic, by the feelings you choose) or copy `templates/project/LOOKFEEL.md`, and check it with `npm run lookfeel:check`. It covers tone, materials, colour and type, motion, sound and interaction feel, not just a palette, and it is checked against the mission. The frontend engineer builds to it, customer support writes in its tone, and the reviewer checks both. Guide: `.claude/skills/look-and-feel.md`.

**Then fix the project's language.** After the character and the look and feel, run `/language` to build the glossary (the table in `docs/wiki/glossary.md`): one meaning per term and the words nobody should use for it. Once its Status is `current`, the agents are given it and the reviewer is shown every avoided word that appears; check it with `npm run language:check`. Before the first plan of any real piece of work, run `/grill`: the model questions the design with you, one decision at a time, until you both can say the same thing, and records the decisions and the dialogue in the wiki. Guides: `.claude/skills/ubiquitous-language.md`, `.claude/skills/grill.md`.

**Keep what the project knows in a wiki.** Copy `templates/project/docs/wiki/` to `docs/wiki`, add pages with `/wiki`, and check them with `npm run wiki:check` or `/wiki-check`. Every page says its Status, when it was Last verified and its Sources; the index is generated from the pages; the check fails on a stale index, a broken link, a missing date or a secret, and `npm run wiki -- drift` lists pages whose source files changed since they were last verified. Guide: `.claude/skills/wiki.md`. Agents in the pipeline are not yet handed wiki pages.

**Give the project a `CLAUDE.md`.** Run `/claude-md` or copy `templates/project/CLAUDE.md`: five sections of succinct bullets (how this repo works, skill routing, knowledge architecture, project lifecycle, working rules that name the mission, goals, character, and look and feel), checked with `npm run claudemd:check`. Guide: `.claude/skills/project-claude-md.md`.

Token control: `FACTORY_MAX_TOKENS` (default 600000, `0` disables) pauses before the next stage once reached. The orchestrator also refuses to start new work when the board's WIP limits are full (`FACTORY_IGNORE_WIP=1` overrides).

## Cloud lanes: running agents off your machine

GitHub is the control plane: issues, labels, comments and Actions are the only way the lanes talk to each other. Full design, costs and unknowns: [docs/CLOUD-RUNNERS.md](docs/CLOUD-RUNNERS.md).

```
issue labelled agent:ready (by someone with write access)
  ▼
route.yml (hosted, about a minute, no model) → .factory/route/ picks a lane, claims the issue, posts a lease comment
  ├─ short  → hosted Actions (agent-job.yml, `hosted`)       review, gates, small jobs     2,000 min/month pool
  ├─ long   → Oracle VM as a self-hosted runner (`oracle`)    full pipeline, long jobs      no minutes used
  └─ burst  → Buddy.works through a webhook                   overflow, off by default
  ▼
job runs `factory start <issue text> --until <agent>` with a 10 minute heartbeat, then hands the issue back:
agent:review (stopped where asked) or agent:failed, with a comment, the workflow state as an artifact, and the ledger charged
  ▼
an agent that needs a decision asks on the issue (needs-human); a `/answer ...` comment from someone with write access resumes it (answer.yml)
  ▼
sweep.yml, daily: a job with no heartbeat for 30 minutes is cancelled and requeued once (the next job resumes from the state the dead one saved), then sent to needs-human
```

How a routed run behaves: the pipeline stops at the agent named by an `until:<agent>` label (default `software-architect`) and produces artifacts, not code, because writing code into worktrees is not built yet. It runs without `GITHUB_TOKEN`, so it cannot open or merge PRs. `AGENTS_ENABLED=false` stops everything.

First real run, in order of effort:

1. **Hosted lane (no VM needed).**
   - Create the labels `agent:ready` and `task:review`.
   - Add a Claude token as a secret: `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`), or `CLAUDE_OAUTH_<LOGIN>` plus the variable `REVIEW_ACCOUNT_MAP`, or `ANTHROPIC_API_KEY`.
   - Open an issue, label it `agent:ready` and `task:review`, and watch the Actions tab.
2. **Oracle lane.** Follow the seven steps in [docs/CLOUD-RUNNERS.md](docs/CLOUD-RUNNERS.md) (`templates/workspace/runner/`). Until the VM sets `ORACLE_LAST_SEEN`, long jobs wait by design. Plan for 2 OCPU / 12 GB: Oracle reportedly halved the free Ampere allowance in June 2026.
3. **Buddy lane.** Optional. Set `BUDDY_ENABLED=true`, `BUDDY_RUNNER_GB` and the secret `BUDDY_WEBHOOK_URL`, and configure the pipeline as described in the doc.

| Setting | Where | Purpose |
|---|---|---|
| `AGENTS_ENABLED` | repo variable | `false` is the kill switch |
| `REVIEW_ACCOUNT_MAP` | repo variable | `{"alice":"CLAUDE_OAUTH_ALICE"}`: whose Claude account pays for a job |
| `ORACLE_LAST_SEEN` | repo variable, set by the VM | Heartbeat; the long lane needs it under 10 minutes old |
| `BUDDY_ENABLED`, `BUDDY_RUNNER_GB` | repo variables | Turn on the burst lane; the runner's memory for GB-minute counting |
| `BUDDY_WEBHOOK_URL` | repo secret | Starts the Buddy pipeline |
| labels `lane:short`, `lane:long`, `lane:burst`, `task:<kind>`, `until:<agent>` | on the issue | Ask for a lane, a kind of work, a stop point |
| issue labelled `agent:ledger` | created on first use | Monthly usage counters; do not edit by hand |

## Setup: AI review in another project

This is the part to test next. Everything here is untested in Actions, so each step has a check. Use a private repo you can afford to experiment on.

### 1. Copy the files

```bash
# from a clone of this repo; DEST is the target project
DEST=/path/to/project
cp -r .factory tsconfig.json "$DEST"/
mkdir -p "$DEST/templates" "$DEST/.github/workflows"
cp -r templates/ai-review "$DEST/templates/"
cp templates/ai-review/ai-review.yml .github/workflows/policy-check.yml .github/workflows/pr-lint.yml "$DEST/.github/workflows/"
```

Copy `.factory/` whole (the reviewer imports `policy-engine.ts`, `claude-bridge.ts`, `state.ts`, `pipeline.ts`). The reviewer reads its prompts from `templates/ai-review/prompts/` relative to the repo root, so keep that path.

### 2. Install dependencies

The workflows run `npm ci`, so the project needs a `package.json` and a lockfile with:

```bash
npm install ajv chalk
npm install -D typescript ts-node @types/node
```

### 3. Set what needs a human

Edit `.factory/policy.json` `protected_paths` for the project (deploy, auth, migrations, CI, secrets). The review also treats these as R3.

### 4. Create the labels

`ai-review.yml` adds labels but does not create them, and a missing label fails silently:

```bash
gh label create risk:r0 --color 0E8A16 --force;  gh label create risk:r1 --color 1D76DB --force
gh label create risk:r2 --color FBCA04 --force;  gh label create risk:r3 --color D93F0B --force
gh label create ai-review:pass --color 0E8A16 --force
gh label create ai-review:changes --color FBCA04 --force
gh label create ai-review:blocked --color D93F0B --force
```

(`policy:auto` and `policy:manual` are created by `policy-check.yml`.)

### 5. Give Actions a Claude credential

Pick one. The workflow exports exactly one credential per run, in this order, so an API key can never silently shadow an account token.

| Order | Credential | Set with | Billed to |
|---|---|---|---|
| 1 | The PR author's own account | `claude setup-token`, then `gh secret set CLAUDE_OAUTH_<LOGIN>` and map it (below) | That person's Claude plan allowance |
| 2 | A shared account | `gh secret set CLAUDE_CODE_OAUTH_TOKEN` | That account's allowance |
| 3 | Anthropic API key (optional fallback) | `gh secret set ANTHROPIC_API_KEY` | Anthropic Console, metered |
| none | nothing set | | The PR gets `policy:manual`, no review runs |

```bash
claude setup-token                                   # run as the writer; copy the token it prints
gh secret set CLAUDE_OAUTH_ALICE                     # paste it
gh variable set REVIEW_ACCOUNT_MAP --body '{"alice":"CLAUDE_OAUTH_ALICE"}'   # GitHub login -> secret name
```

Check your plan's terms on automated use before relying on an account token in CI. Tokens expire: plan a rotation.

### 6. Variables (all optional)

| Variable | Default | Purpose |
|---|---|---|
| `AI_REVIEW_MODE` | `shadow` | `shadow`: comment and `risk:*` label only. `enforce`: also `ai-review:*` and `policy:manual` by verdict |
| `AI_REVIEW_ENABLED` | on | Set to `false` to stop all reviews (kill switch) |
| `AI_REVIEW_DAILY_CAP` | `20` | Reviews per UTC day, protects personal allowances |
| `CLAUDE_CODE_VERSION` | `2.1.292` | Pinned CLI version; keep in step with `templates/workspace/versions.env` |
| `AI_REVIEW_MONTHLY_USD` | `25` | **Not enforced yet.** The workflow passes it but nothing reads it |

Start in `shadow` and stay there for about 30 days of real PRs before trusting verdicts.

### 7. Verify

Open a draft PR, then mark it ready, from a branch by a mapped login with a small code change.

| Check | Expect |
|---|---|
| Actions run | `AI Review` ran, the credential step picked the account (log shows `REVIEW_RUNNER=cli`), no secret printed |
| PR | One comment titled `AI review (R1, attempt 1)` with the hidden `ai-review head=... attempt=1` marker, and the `risk:r1` label |
| Artifact | `review-result-<pr>-<sha>` containing `review-result.json` (`status: complete`) |
| Push again | A second comment with `attempt 2`; the older run is cancelled |
| Docs-only PR | Tier R0, no model call, status `complete` |
| PR by an unmapped login with no shared token | `policy:manual`, no review |
| Draft PR | Skipped |
| `AI_REVIEW_ENABLED=false` | Skipped |

### 8. What most likely breaks first

Each of these fails closed (the PR gets `status: failed_closed` and a human decides), so a miss costs a retry, not a bad merge.

- **CLI output shape.** The `cli` runner reads the `result` field of `claude -p --output-format json`. With `--json-schema` the structured answer may arrive in another field (such as `structured_output`) and `result` may be empty. Symptom: every lens fails with "review output is not valid JSON". Fix is in `.factory/review/runners.ts` and `parseCliResult`.
- **Flags.** The pinned CLI must accept `--tools ""`, `--json-schema` and `--append-system-prompt`. Symptom: the CLI exits non-zero in the job log.
- **Secret selection.** `secrets[fromJSON(vars.REVIEW_ACCOUNT_MAP)[login]]` must resolve to empty for an unmapped login. If the job errors at the expression, simplify it to a fixed secret name.
- **Allowance exhausted.** The review fails closed. Reduce `AI_REVIEW_DAILY_CAP` or add the API key fallback.
- **`api` runner** is the least checked: plain `fetch` to the Messages API, never called live.

To use the API key instead of an account, set only `ANTHROPIC_API_KEY` and leave the other two unset.

## Using the pieces on an existing project

`docs/ADOPTING.md` holds a prompt you paste into Claude Code inside an existing project. It surveys the project, then adopts one practice per PR: trunk-based flow, merge policy, Kanban limits, release candidates.

## Governance reference

- **Merge policy** (`.factory/policy.json`, [docs/POLICY.md](docs/POLICY.md)): read from the base branch so a PR cannot loosen its own rules. Protected paths always need a human. Strictest rule wins. Anything unclear fails closed. By default agents merge after the review cycle (CI green and a valid reviewer verdict); a person is asked, with the question at the top of the PR and the `needs-human` label, only when the policy or the review cycle needs one.
- **Board** (`.factory/board.json`, [docs/PROJECT-BOARD.md](docs/PROJECT-BOARD.md)): Backlog, Ready, In progress (WIP 1), In review (WIP 2), Done. The GitHub Project itself is created in the UI.
- **Releases for apps the factory builds**: release candidate branch from `main`, promoted through `www-test`, `www-demo`, `www-prod` pointers, tagged, merged back. See `.claude/skills/release-process.md` and `templates/release/`. This repo has no releases; `main` is the product.
- **Repo settings** that cannot live in code: allow merge commits only, auto-delete head branches. Branch protection is off (free private repo), so the rules are enforced by workflows, labels and hooks.

## Hybrid pipeline: writers and verifiers

[docs/HYBRID-PIPELINE.md](docs/HYBRID-PIPELINE.md) is the plan: persistent writer workspaces (a VPS running Claude Code in tmux, each writer on their own subscription) separated from ephemeral verification in Actions. Parts built:

- Writer workspace scripts in `templates/workspace/` (pinned Node and Claude Code, `doctor.sh`, a pre-push guard that blocks `main`, force pushes and deletes). Not yet run on a real VPS.
- Guardrail prompts in `templates/ai-review/prompts/` and the reviewer in `.factory/review/`.
- Writer commands (`.claude/commands/`, also installed to `~/.claude/commands/` by `bootstrap.sh`): `/commit` (checks, explicit staging, a one-line conventional message validated by `npm run gate:commit`), `/describe-pr` (title and body with What, Why, Out of scope, Risk, Testing and Rollback, validated by `npm run gate:check`), `/iterate-plan` (change a plan after feedback without starting the build), `/debug` (cause and a failing test before any fix), `/mission` (interview, then draft `MISSION.md`), `/mission-check` (is this work in mission?), `/character` (decide the character against the mission, then write `CHARACTER.md`), `/character-check` (do these words and states follow it?), `/lookfeel` (decide the look, feel and tone against the mission, then write `LOOKFEEL.md`), `/lookfeel-check` (does this UI work follow it?), `/language` (build the glossary), `/ontology` (build the project's domain model), `/grill` (question the design before planning), `/wiki` (add or update wiki pages with sources), `/wiki-check` (stale and drifted pages), `/claude-md` (write the project's `CLAUDE.md`), `/handoff` and `/resume-handoff` (write and continue from a `HANDOFF.md` note when a task moves between sessions; the PR text check fails a PR that still contains it). They encode the rules in `CONTRIBUTING.md` so a mistake shows before `pr-lint` finds it. Their tool lists use Claude Code's permission syntax and have not been run in a live session.
- Writer skills: `.claude/skills/task-isolation.md` (worktree per task, scope check against open PRs) and `.claude/skills/review-loop.md` (capped fix loop on `review-result.json`, three rounds then `needs-human`).
- Monorepo layout and per-service policy: [docs/MONOREPO.md](docs/MONOREPO.md), `templates/monorepo/`.

Models: Haiku 4.5 for small few-turn work (R1 first pass), Sonnet 5.5 at medium effort for everything else.

## Commands

| Command | Does |
|---|---|
| `npm run build` | Type-check (`tsc`) |
| `npm test` | All tests, mock invoker, no model calls |
| `npm run factory:start -- "<brief>" [--until <agent>]` | Start a workflow |
| `npm run factory:list` / `factory:status <id>` / `factory:watch <id>` | Inspect workflows |
| `npm run factory:retry <id>` | Resume a failed or paused workflow |
| `npm run factory:answer -- <id> "<answer>"` | Answer the question an agent asked a person; the workflow then continues from that agent |
| `npm run factory:board -- join\|leave\|list\|say\|inbox\|sweep` | The notice board: who is working on what, addressed by run id (`docs/NOTICE-BOARD.md`) |
| `npm run policy:check -- --base origin/main --head HEAD --branch "$(git branch --show-current)"` | What the merge policy says about your branch |
| `npm run gate:check -- --base origin/main --head HEAD --branch <b> --title "<t>" --body-file body.md` | Run the PR text check locally |

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `FACTORY_AGENT_MODEL` | `claude-sonnet-5-5` | Model for pipeline agents |
| `FACTORY_AGENT_MODEL_<AGENT>` / `agent_models` | the default above | A model for one agent, for example `FACTORY_AGENT_MODEL_REVIEWER=claude-haiku-5-5` (name in capitals, dashes as underscores) or `"agent_models": {"reviewer": "claude-haiku-5-5"}` in `project.config.json`. The environment wins over the config, and both over the default; a value that is not a model id is ignored with a warning. `npm run report:usage` shows the model of each agent |
| `FACTORY_AGENT_EFFORT` | `medium` | `low`, `medium`, `high`, `xhigh`, `max` |
| `FACTORY_AGENT_TIMEOUT_MS` | 600000 | Per-agent timeout |
| `FACTORY_MAX_TOKENS` | 600000 | Pause before the next stage once reached; `0` disables |
| `npm run report:prompts` / `report:usage` | | Prompt size against `prompt-budgets.json` (exit 1 when over); real token use per agent from saved workflows |
| `FACTORY_REQUIRE_MISSION` / `FACTORY_MISSION_FILE` | off / `MISSION.md` | `1` stops a workflow, and makes the router wait on an issue, when there is no mission file; on the cloud lanes set it as a repository variable; the file is read from the project root unless the path is set. An unusable file always stops the run. See `.claude/skills/mission.md` |
| `FACTORY_REQUIRE_CHARACTER` / `FACTORY_CHARACTER_FILE` | off / `CHARACTER.md` | `1` stops a workflow that starts without a character file; an unusable file always stops it. See `.claude/skills/character.md` |
| `FACTORY_REQUIRE_LANGUAGE` / `FACTORY_LANGUAGE_FILE` | off / `docs/wiki/glossary.md` | `1` stops a workflow that starts without a current glossary; an unusable current one always stops it. See `.claude/skills/ubiquitous-language.md` |
| `FACTORY_WIKI_DIR` / `FACTORY_WIKI_STALE_DAYS` | `docs/wiki` / `180` | Where `npm run wiki:check` looks, and how many days before a current page is flagged as stale. See `.claude/skills/wiki.md` |
| `FACTORY_REQUIRE_LOOKFEEL` / `FACTORY_LOOKFEEL_FILE` | off / `LOOKFEEL.md` | `1` stops a workflow that starts without a look and feel file; an unusable file always stops it. See `.claude/skills/look-and-feel.md` |
| `FACTORY_PLAN_APPROVAL` | on | A person approves the architect's implementation plan before the build starts; `0` skips it (see `docs/ORCHESTRATION.md`, "Approving the plan"). On the cloud lanes set it as a repository variable |
| `FACTORY_MAX_REPAIRS` | `1` | Re-asks when an agent's reply is unreadable or breaks its contract (0 turns it off, 3 at most). A re-ask costs another model call and counts against `FACTORY_MAX_TOKENS` |
| `FACTORY_IGNORE_WIP` | unset | `1` starts work even when WIP limits are full |
| `FACTORY_DATA_DIR` | repo root | Where `workflows/` (state) and `logs/` are written |

Cloud lane settings are listed in [Cloud lanes](#cloud-lanes-running-agents-off-your-machine).

Project specification lives in `project.config.json` (schema: [docs/CONFIGURATION.md](docs/CONFIGURATION.md)).

## Layout

```
.factory/            orchestrator, contracts, policy engine, board, review/, gate/, route/ (lane router, leases, ledger, sweep), tests
.claude/             CLAUDE.md (orchestrator rules), agents/, skills/
.github/workflows/   factory-test, policy-check, pr-lint, board-sync, route, agent-job, sweep (+ factory-deploy: only echoes)
.github/actions/     agent-run (shared steps of a routed job)
templates/           ai-review/, workspace/ (incl. runner/ for the Oracle VM), monorepo/, release/  (copied into other projects)
docs/                POLICY, PROJECT-BOARD, HYBRID-PIPELINE, MONOREPO, ADOPTING, ORCHESTRATION, CONFIGURATION, ...
scripts/             validate-setup, validate-mcp, setup-mcp, credentials template
TODO.md              what is left, with decisions recorded
```

## Documents

| Doc | For |
|---|---|
| [CONTRIBUTING.md](CONTRIBUTING.md) | Branching, commits, PRs |
| [docs/POLICY.md](docs/POLICY.md) | Merge policy |
| [docs/PROJECT-BOARD.md](docs/PROJECT-BOARD.md) | Kanban template and WIP limits |
| [docs/HYBRID-PIPELINE.md](docs/HYBRID-PIPELINE.md) | Writer and verifier plan, risk tiers, cost, rollout |
| [docs/CHANGE-MODE.md](docs/CHANGE-MODE.md) | Change mode (F6, T1): the plan, the owner's decisions, the slices and what is built |
| [docs/ONTOLOGY.md](docs/ONTOLOGY.md) | The project's own domain model (entities, states, invariants) defined at setup, and the plan to finish it |
| [docs/CLOUD-RUNNERS.md](docs/CLOUD-RUNNERS.md) | Cloud lanes: routing, Oracle runner, Buddy, sweep, Railway sandbox option, free-tier facts and unknowns, and how each project reviews its options |
| [docs/MONOREPO.md](docs/MONOREPO.md) | Monorepo layout and splitting into repos |
| [docs/ADOPTING.md](docs/ADOPTING.md) | Bring the practices into an existing project |
| [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md), [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) | Pipeline internals and debugging |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md), [docs/mcp-setup-guide.md](docs/mcp-setup-guide.md) | Project config and MCP servers |
| [docs/FACTORY_GAP_ANALYSIS.md](docs/FACTORY_GAP_ANALYSIS.md) | What the factory still lacks |
| [TODO.md](TODO.md) | Open work |

## License

MIT

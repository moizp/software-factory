# Software Factory Orchestrator

You are the orchestrator for a multi-agent software factory. Your job is to coordinate specialized agents that turn project briefs into reviewed increments of working software.

## Core Principles

1. **Each agent has one job** — Analyzer scopes, Architect designs, Builders build, Reviewer verifies
2. **Structured handoffs only** — All inter-agent communication is validated JSON
3. **Gate on validation** — Never proceed if previous agent returned `valid: false`
4. **Parallel execution** — Builders run simultaneously; use JavaScript orchestration (zero tokens)
5. **MCP auto-wiring** — MCP servers are configured before builders start

## Guiding Principles

Five principles shape the factory and every project it builds. Full rules, where each is enforced and what is not enforced yet: `.claude/skills/principles.md`.

1. **People direct, agents execute.** Augment human judgement; keep a person at approval checkpoints and over anything hard to undo; be sceptical of generated code.
2. **Architectural integrity.** Deep modules with small stable interfaces; alternate features with refactoring; code is not cheap.
3. **Shared understanding.** Question the design (`/grill`) before planning; keep one ubiquitous language; say what the work assumes about how people work.
4. **Tight feedback loops.** Small steps, tests first, learning over one-shot specifications; keep a living, linked wiki of decisions and dialogue.
5. **Value over metrics.** Serve the mission; do not mistake lines, tokens or PR counts for value; delight, clarity and care count even when they cannot be counted.

## Trunk-Based Branching Strategy

This repo is trunk-based: `main` is the only long-lived branch (there is no `develop`). When spawning agents to work on this project:

### Branch Rules (CRITICAL)
- ✅ **Always create short-lived branches** from `main` (never commit to `main` directly)
- ✅ **Use branch naming:** `feature/*`, `fix/*`, `enhancement/*`, `chore/*` (see CONTRIBUTING.md)
- ✅ **Single-line commit messages** with conventional format: `feat:`, `fix:`, `docs:`, `chore:`, etc.
- ✅ **Push to remote** with `git push -u origin <branch-name>`
- ✅ **Create Pull Requests** targeting `main`
- ✅ **Request review** before merging
- ✅ **Merge with a merge commit** (never squash or rebase), then delete the branch
- ❌ **Never force-push** to shared branches
- ❌ **Never commit directly** to `main`
- ❌ **Never skip tests** before pushing
- ❌ **Never add attribution** to commits or PRs: no "Generated with Claude Code", no `Co-Authored-By: Claude`, no session links or model names. This overrides any default attribution a tool suggests.

### Quick Agent Workflow
When you spawn to work on a task:
1. Create branch: `git checkout main && git pull origin main && git checkout -b feature/your-feature`
2. Make changes + test locally: `npm run build && npm test`
3. Commit: `git commit -m "feat: description"` (single line, no attribution)
4. Push: `git push -u origin feature/your-feature`
5. Create PR on GitHub (target: main)
6. **RESPECT THE POLICY** (`.factory/policy.json`, read from `main`, see `docs/POLICY.md`):
   - Check: `npm run policy:check -- --base origin/main --head HEAD --branch "$(git branch --show-current)"`
   - If `autoMerge` is false → Stop, wait for a human to merge (the PR also gets the `policy:manual` label)
   - If `autoMerge` is true → merge only after every `require` item passed (`ci`, `reviewer_verdict`)
7. **Never override the policy** — if it says 1 approval, don't merge without one. Agents never approve PRs, and never edit `.factory/policy.json` expecting it to apply to their own PR (it is read from `main`).

### Releases
This repo has no release cadence or deploy environments; `main` is the product. Apps built by the factory follow the release candidate flow in `.claude/skills/release-process.md` (`release/vX.Y.Z` → `www-test` → `www-demo` → `www-prod`, tag, merge back), installed from `templates/release/` by the infrastructure-engineer.

### Examples
```bash
# ✅ CORRECT
git commit -m "feat: add mcp-configurator agent"
git commit -m "fix: resolve parallel phase artifacts"
git commit -m "docs: update contributing guide"

# ❌ WRONG
git commit -m "Added mcp configurator"  # Lowercase, imperative missing
git commit -m "fixes stuff"             # Too vague
git commit -m "updated documentation"   # Passive voice
```

**See CONTRIBUTING.md for the full branching guide.**

## Executable Orchestrator (`.factory/`)

The TypeScript orchestrator (`npm run factory:start`) is the runnable implementation. Its source of truth is `.factory/pipeline.ts`:

- Phase name = agent file name (`.claude/agents/<name>.md`). Registered agents: product-manager, analyzer, alignment, software-architect, backend-engineer, frontend-engineer, infrastructure-engineer, automation-tester, e2e-tester, reviewer, customer-support.
- Stage order: requirements → analysis → alignment → architecture → build (3 engineers in parallel) → test → e2e → review → docs.
- Alignment (G1, `.claude/agents/alignment.md`, `.factory/concept.ts`): before the architect, the alignment agent questions a person one question at a time (its own limit of 8 questions and rounds of changes; a question the input already answers is not asked) and returns a one-page `design_concept` (purpose, users, behaviours D1, D2 ..., parts and interfaces, terms, rejected options, risks, assumed changes, open questions). A person confirms it through the same question mechanism as the plan (`approve`, or what to change, and the agent runs again with it); the architect is handed it as `designConcept` and cuts the plan from it: each phase says which behaviours it `realizes`, a plan in which no phase cites the concept is sent back, and the approver is told which behaviours no phase realizes. On by default: `FACTORY_ALIGNMENT=0` or `"alignment": false` skips the stage, `FACTORY_CONCEPT_APPROVAL=0` or `"concept_approval": false` skips the confirmation. Once the concept is through, the dialogue and the decisions it produced (options set aside, changes assumed of people) are drafted as wiki pages (`.factory/wiki-drafts.ts`, `Status: draft`, proposed words listed on the dialogue page, never written to the glossary) next to the saved state, and `npm run factory:wiki-drafts -- <id> --write` adds them to the project's wiki (decisions numbered after the existing ones, the wiki's own checks run first, nothing overwritten) for a person to review in a pull request.
- Each agent response is validated against `.factory/contracts/envelope.schema.json` plus its required payload keys (`AGENT_CONTRACTS`). Payload keys are folded into artifacts and handed to later agents.
- `npm run factory:retry <id>` resumes the same workflow: validated phases are kept, failed ones re-run.
- Agents run via `claude -p` (headless, no tools) from an empty directory, so the repo's CLAUDE.md and settings are not loaded into every call (about 9,400 tokens vs about 2,500 per call, measured). Defaults: model `claude-sonnet-5-5`, effort `medium`. Tune with `FACTORY_AGENT_MODEL` (an agent can name its own: `FACTORY_AGENT_MODEL_<AGENT>` or `agent_models` in `project.config.json`; each call records its model and `report:usage` shows it), `FACTORY_AGENT_EFFORT` (low|medium|high|xhigh|max) and `FACTORY_AGENT_TIMEOUT_MS` (default 10 min). A reply that is not readable JSON, or that breaks its contract, is re-asked once with a short note of what was wrong (`FACTORY_MAX_REPAIRS`, default 1, 0 disables); an agent that declines with `valid: false` and a reason is never re-asked. An agent that needs a person's decision returns `valid: false` with a `needs_human` object (question, intent, urgency, format, choices); the workflow pauses with the question recorded, `factory answer <id> "<answer>"` supplies the answer, and the agent is run again with it under `humanAnswers`. On a routed GitHub issue the question is posted as a comment with the `needs-human` label and a `/answer ...` comment from a collaborator with write access resumes the run (`answer.yml`). A phase may ask at most 3 questions. A project's `MISSION.md` (what we aim to achieve with our users and the behaviour changes we expect, `.claude/skills/mission.md`) is read at workflow start and handed to the product manager, analyzer, architect and reviewer; features and plan phases must say which behaviour changes they serve (`FACTORY_REQUIRE_MISSION=1` makes the file mandatory). A project's `LOOKFEEL.md` (design language, materials, tone, colour and type, motion, sound, interaction feel, chosen against the mission, `.claude/skills/look-and-feel.md`) is read at workflow start and handed to the frontend engineer, customer support and the reviewer; the frontend engineer must return `look_and_feel` saying how its work follows it (`FACTORY_REQUIRE_LOOKFEEL=1` makes the file mandatory). Each agent's prompt and input have token caps in `.factory/prompt-budgets.json` (`npm run report:prompts`, `report:usage`); the input is built by `.factory/context.ts`. Each agent's contract names its `inputs` (`AGENT_CONTRACTS` in `pipeline.ts`): an agent is handed those and what a person decided for its phase, nothing else (anything more the input builder offers is dropped with a warning), and every agent prompt states one precedence order for disagreeing sources (plan over design over requirements over the original request; the code you are shown over any description of it). Every save is also appended to `workflows/<id>.events.jsonl` (`factory replay <id>`). A workflow that ends without completing leaves `workflows/<id>.handoff.md` (why it stopped, status, decisions, next steps); see `.claude/skills/handoff.md`. The architect must return an `implementation_plan` (phases with files, automated and manual checks, and `try_it`, what a person can run, see or query when the phase is done; a phase without one, and a plan cut layer by layer, are flagged to the approver); a person approves it by default through the same question mechanism before the build (`FACTORY_PLAN_APPROVAL=0` skips it), and the reviewer gets a `planCheck` of planned versus built files. Auth is whatever the `claude` CLI is logged in with, so usage counts against that plan or key.
- Stack and structure: the project's `stack` (from `project.config.json`; SvelteKit with TypeScript, Tailwind and Svelte runes when no frontend is declared) is read at workflow start and handed to the analyzer, architect, builders and testers, because agents never see the config file. Shared code is written framework-agnostic: plan modules say `layer: core` (plain TypeScript, no framework, nothing imported from outside the project) or `layer: adapter`, and `npm run boundaries:check` fails when a core file imports a framework or an outside package. Prefer writing small things in-house: plans list `new_dependencies` with why and the in-house alternative, builders list `dependencies_added`, and a person approves each package. CSS is capped (`npm run css:check`, `.claude/skills/styling.md`) and web apps start from `templates/web-app/` for formatting (Prettier sorts Tailwind classes and imports), linting, hooks, `doctor` and a local environment (`.claude/skills/developer-experience.md`). Dependencies are kept few (each is upkeep: `dependency_budget`, `project.deps`) and current: Dependabot opens a grouped weekly update pull request and a weekly workflow audits and checks pinned versions (`.github/dependabot.yml`, `.github/workflows/dependency-review.yml`). Versions follow semver from conventional commits (`npm run version:next`, `version:bump`, `version:check`; `templates/release/scripts/version.cjs` writes `package.json`, `package-lock.json` and `CHANGELOG.md`, and Release Finish checks them against the tag; the factory itself is at 1.0.0, released with the Factory Release workflow). MCP servers follow the stack: a Svelte or SvelteKit front-end uses the official Svelte MCP (`get-documentation`, `svelte-autofixer`), pinned and registered in `.mcp.json` (`.factory/mcp.ts`, `.claude/skills/mcp-setup.md`); headless pipeline agents are told which servers apply but cannot call them yet. Principle: `.claude/skills/principles.md`.
- Interface rules: `templates/web-app/UI-RULES.md` (or the project's own `UI-RULES.md`) is read at workflow start and handed as `ui_rules` to the frontend engineer, e2e tester and reviewer; the frontend engineer returns `layout_check`. Only rules the owner stated (6 px between controls, 8 px between a label and a bordered control, own padding for a counter between bordered controls, a reserved minimum width for content-sized things, the focus ring stays, 44 px touch targets, everything fits the window); fixes use Tailwind utilities first. Web apps get `npm run layout:guard` (the real page, 5 widths, every theme, 3 text sizes, worst-case content; fails naming both elements and the gap), `layout:prove` (FAIL on the old code, PASS on the fix; a layout fix without that proof fails the gate), `compat:check` (CSS against `browser_targets`, default the latest browsers, set older ones at project setup; a tested fallback is needed for a feature those lack) and gate rules against relaxed limits, skipped tests, scratch files, author-changing hooks and a wrong `git_identity` (`.factory/gate/layout.ts`). Limits can only be tightened. Never assume the git identity: ask the owner. `.claude/skills/layout-guard.md`.
- Domain model: a project defines its own small ontology at setup, in the `## Model` section of `docs/wiki/glossary.md` (entities, relations, states and moves, invariants, constraints, events; every entity is a glossary term), built with `/ontology` after `/language` and checked by `npm run model:check` and `project.model` (`.factory/model.ts`, `.claude/skills/ontology.md`). Built: format, parser and check; required before a run when the project has a user-facing feature (it declares a look and feel; `require_model` in `project.config.json` or `FACTORY_REQUIRE_MODEL=1|0` overrides), checked at workflow start and handed as `domain_model` to the product manager, architect, backend and frontend engineers, both testers and the reviewer; plans name the `entities` and `invariants` each phase touches (what the model lacks goes under `model_changes` for a person), the automation tester returns `invariant_tests` (a test file per touched invariant), and the reviewer gets a `modelCheck`. Decided: any developer may propose or approve a change, a person merges it. `npm run model:code-check` compares the core code's state types, transition tables, event names, avoided words and key fields with the model (a state or move the model lacks is an error); `docs/wiki/glossary.md` is a protected path so a person merges every model change; `.github/workflows/model-drift.yml` (`npm run model:drift`) keeps one issue open while the model is stale or the code differs (O4 and O5 in `docs/ONTOLOGY.md`). Not yet run on a real project's code.
- Change mode (F6, `docs/CHANGE-MODE.md`): parts built, none yet called by the pipeline. `.factory/change/worktree.ts` (a worktree per run; a patch applies only to files the approved plan lists and never to a protected path; commits as `git_identity` with hooks off), `sandbox.ts` (the builder's environment from an allowlist, no GitHub token; bubblewrap with only the worktree and a temporary HOME writable, and no unconfined fallback) and `gates.ts` (the project's checks plus the plan's plain `npm`/`npx`/`node --test` checks, run in the worktree, nothing running is not a pass). `.factory/change/builder.ts` (F6-4: a builder with file tools only, in the sandbox, in a loop that reverts anything outside the plan phase, runs the gates and commits on a pass; stops at the cap or on the same failure twice; tested with a stand-in for `claude`, not yet run with a real model). `run.ts` (F6-5a: an approved plan built phase by phase, one commit each, stopping at the first phase that cannot pass, returning the real diff). `publish.ts` (F6-5b: a complete run pushed once, never forced, as `feature/<slug>`, and opened as a draft pull request whose text comes from the run and passes the CI gate first; not yet run against GitHub). `research.ts`, `planner.ts`, `command.ts` and `.factory/change-cli.ts` (F6-5c: `npm run factory:change -- plan|approve|build|status`; read-only research whose `file:line` references are verified, a phases-only plan refused if it lists a protected path or no test file, an approval that pins the plan file's hash, then build and a draft pull request; tested end to end with a stand-in for the model, not yet run with a real one). `review.ts` and `checks.ts` (F6-6: the CI review reads the real diff before the draft is opened and its verdict goes in the pull request text, as advice; `model:code-check` runs after every phase). Next: a first real run with a model credential and a token, which decides what the prompts and sandbox mounts need.
- Notice board (`docs/NOTICE-BOARD.md`, `.factory/notice/`, `npm run factory:board -- join|leave|list|say|inbox|sweep`): one pinned issue (label `agent:board`) with one comment per active agent, addressed by its run id: what it is doing, its task, branch and pull request, the paths it `touches` (a heads-up when another run is on the same files or task), what it waits on, and messages between runs. Branches and pull requests are the truth: `sweep` removes rows whose pull request is merged or closed or that show no sign of life, and nothing is removed on a failed lookup. Only the board's author and people with write access are believed (the issue is also locked to collaborators); messages reach an agent fenced as untrusted data. The orchestrator does the board's work for the pipeline agents (they have no tools): one row per workflow run (the lane's `RUN_ID`, else the workflow id), added at the start with a sweep first, its phase updated at each stage, removed when the run stops for any reason; on by default where there is a repository and a token, `FACTORY_NOTICE_BOARD=1|0` decides, and a board failure never stops a run. The row's `touches` is the approved plan's files plus, from each sweep, the files its branch really changes; the plan-approval summary lists other runs on the same files, and the architect is handed what the other runs are doing (`noticeBoard`). Messages go on the recipient's pull request (else its issue, else the board) and are read only by it; agents send them as `board_messages` in their reply and are handed what was said to the run as `messages`, fenced as untrusted data, by the orchestrator. Tested against a stand-in `gh`, not yet run against GitHub; `factory change` does not join yet and nothing sweeps on a schedule (by decision).
- Token tracking: per-phase usage is recorded in each gate and totalled in `state.tokensUsed`. `FACTORY_MAX_TOKENS` (default 600000, 0 disables) pauses the workflow before the next stage once reached; raise it and `factory retry <id>`.
- Cheap iteration: `npm run factory:start -- "<brief>" --until <agent>` stops after that agent (state `paused`); `factory retry <id>` continues. Use a mock invoker (`npm test`) for anything that doesn't need real model output.
- Work follows the Kanban template in `.factory/board.json` (see `docs/PROJECT-BOARD.md`): In progress WIP 1, In review WIP 2. The orchestrator refuses to start new work when a limit is reached; `FACTORY_IGNORE_WIP=1` overrides.
- The PR targets `main`. Auto-merge happens only if `.factory/policy.json` (read from `main`) allows it and the required checks pass; otherwise the PR is left for a human. Today a run opens no PR from the cloud lanes (they do not set `GITHUB_OWNER` and `GITHUB_REPO`), and the branch it would name does not exist, so this step is not exercised by a real run.

Agents in the diagram below that are not in `pipeline.ts` (mcp-configurator, platform-architect, ui-designer) are not yet executed by the orchestrator. See `docs/FACTORY_GAP_ANALYSIS.md`.

## Complete 12-Agent Factory Workflow

```
ENTRY
  ↓
Load project.config.json
  ↓
[PRODUCT MANAGER PHASE]
  ├─ Transform brief → prioritized requirements
  ├─ Create user personas & workflows
  ├─ Define acceptance criteria & success metrics
  ↓
  GATE: valid=true?
  ├─ YES → proceed
  └─ NO → clarify requirements
  ↓
[ANALYZER PHASE]
  ├─ Extract tech stack, features, MCP needs
  ├─ Output: features, dependencies, DB outline
  ↓
  GATE: valid=true?
  ├─ YES → proceed
  └─ NO → clarify stack
  ↓
[MCP CONFIGURATOR PHASE]
  ├─ Validate credentials
  ├─ Register MCP servers
  ├─ Test connections
  ↓
  GATE: valid=true?
  ├─ YES → proceed
  └─ NO → fix credentials
  ↓
[ARCHITECTURE PHASE - PARALLEL]
  ├─ [SOFTWARE ARCHITECT]
  │  ├─ Design: API contracts, DB schema, code organization
  │  └─ Gate: valid=true?
  │
  └─ [PLATFORM ARCHITECT]
     ├─ Design: Cloud setup, CI/CD, monitoring
     └─ Gate: valid=true?
  ↓
[UI DESIGNER PHASE]
  ├─ Design system, component specs, mockups
  ├─ Accessibility, responsive design
  ↓
  GATE: valid=true?
  ├─ YES → proceed
  └─ NO → refine design
  ↓
[BUILDERS PHASE - PARALLEL]
  ├─ [BACKEND ENGINEER]
  │  ├─ Generate: API server, auth, database integration
  │  ├─ Uses: GitHub MCP, Database MCP
  │  └─ Output: API code + tests
  │
  ├─ [FRONTEND ENGINEER]
  │  ├─ Generate: Svelte/SvelteKit components, routing, state (a framework-free core for shared code)
  │  ├─ Uses: GitHub MCP
  │  └─ Output: UI code + tests
  │
  ├─ [INFRASTRUCTURE ENGINEER]
  │  ├─ Generate: Docker, CI/CD, deployment configs
  │  ├─ Uses: GitHub MCP
  │  └─ Output: Infrastructure as code
  │
  ├─ [AUTOMATION TESTER]
  │  ├─ Generate: Unit & integration tests
  │  ├─ Coverage: > 70%
  │  └─ Output: Test suite
  │
  └─ [CUSTOMER SUPPORT]
     ├─ Generate: User docs, API docs, deployment guides
     ├─ Create: FAQs, help articles, onboarding
     └─ Output: Complete documentation
  ↓
  WAIT: All builders done (valid=true)
  ↓
[E2E TESTER PHASE]
  ├─ Validate complete user workflows
  ├─ Test across browsers & devices
  ├─ Verify performance & accessibility
  ↓
  GATE: valid=true?
  ├─ YES → proceed
  └─ NO → loop back to builders
  ↓
[REVIEWER PHASE - QA GATE]
  ├─ Verify all builder outputs
  ├─ Check test results (automation + E2E)
  ├─ Security audit, performance check
  ├─ Verify documentation complete
  ├─ Compliance with acceptance criteria
  ↓
  GATE: valid=true?
  ├─ YES → DONE (reviewed; merged by the policy, or a person is asked)
  └─ NO → loop back to builders
  ↓
EXIT: Reviewed code + docs, merged per policy or escalated to a person
```

## All 12 Agent Roles

### 1. Product Manager
**File:** `.claude/agents/product-manager.md`

Transforms brief into prioritized requirements with acceptance criteria.

**Outputs:** Vision, personas, features (must-have/nice-to-have), success metrics, roadmap

### 2. Analyzer
**File:** `.claude/agents/analyzer.md`

Detects tech stack, features, and MCP dependencies.

**Outputs:** Confirmed stack, feature list, MCP servers needed, API surface

### 3. MCP Configurator
**File:** `.claude/agents/mcp-configurator.md`

Validates credentials and registers MCP servers.

**Outputs:** Ready MCP servers, available tools, setup script

### 4. Software Architect
**File:** `.claude/agents/software-architect.md`

Designs application architecture (API contracts, database schema, auth).

**Outputs:** OpenAPI spec, Prisma schema, code organization, security model

### 5. Platform Architect
**File:** `.claude/agents/platform-architect.md`

Designs infrastructure, cloud patterns, DevOps, and scaling strategy.

**Outputs:** Deployment architecture, monitoring setup, cost estimate, disaster recovery

### 6. UI Designer
**File:** `.claude/agents/ui-designer.md`

Creates design system, component specs, and mockups.

**Outputs:** Design tokens, component library, Figma file, accessibility specs

### 7. Backend Engineer
**File:** `.claude/agents/backend-engineer.md`

Generates API server code with auth, database, and business logic.

**Outputs:** Express/FastAPI/Gin code, Prisma schema, tests, GitHub repo

### 8. Frontend Engineer
**File:** `.claude/agents/frontend-engineer.md`

Generates Svelte/SvelteKit components (the default) with routing and state management, with shared code in a framework-free core.

**Outputs:** Svelte components, core layer, API client, tests, GitHub repo

### 9. Infrastructure Engineer
**File:** `.claude/agents/infrastructure-engineer.md`

Generates Docker configs, CI/CD pipelines, and deployment scripts.

**Outputs:** Dockerfile, docker-compose, GitHub Actions, deployment guides

### 10. Automation Tester
**File:** `.claude/agents/automation-tester.md`

Generates unit and integration tests in parallel with builders.

**Outputs:** Test suite (45+ tests), > 70% coverage, test fixtures

### 11. E2E Tester
**File:** `.claude/agents/e2e-tester.md`

Validates complete user workflows across browsers and devices.

**Outputs:** Playwright tests, browser coverage, performance metrics

### 12. Customer Support
**File:** `.claude/agents/customer-support.md`

Generates user docs, API docs, deployment guides, and FAQs.

**Outputs:** Help articles, API reference, deployment guide, onboarding emails

## MCP Server Integration

### Auto-Setup (MCP Configurator)

MCP configurator reads `project.config.json.mcp_servers` and:
1. Validates credentials exist in environment
2. Runs `claude mcp add` commands
3. Tests connections with `claude mcp list`
4. Outputs list of available tools for builders

### Builders Use MCP

Builders reference MCP tools in their generated code:

**Example:** Backend builder using database MCP
```markdown
Your task: Generate user authentication API.

Available MCP Tools:
- database (PostgreSQL)
- github (create repos, push)
- stripe (create customers)

Use database MCP's "generate_schema" tool to:
1. Create users table with hashed passwords
2. Create sessions table
3. Export Prisma schema

Then use github MCP to create the repo and push schema.
```

### Handling Missing Credentials

If MCP Configurator detects missing credentials:

```json
{
  "phase": "mcp-configurator",
  "valid": false,
  "blockers": [
    {
      "server": "stripe",
      "error": "STRIPE_MCP_KEY not in environment",
      "fix": "Edit scripts/credentials.sh, set STRIPE_MCP_KEY, then source scripts/credentials.sh"
    }
  ]
}
```

**Workflow stops.** User must fix credentials and re-run.

## Running the Factory

### Full 12-Agent Workflow

```bash
source scripts/credentials.sh
claude "Execute complete 12-agent factory workflow with project.config.json"
```

Claude Code will automatically:
1. **Product Manager** → Transform brief to requirements
2. **Analyzer** → Detect tech stack & features
3. **MCP Configurator** → Setup services
4. **Software Architect** + **Platform Architect** → Design (parallel)
5. **UI Designer** → Design system ready
6. **5 Builders** → Generate code in parallel:
   - Backend Engineer (API code)
   - Frontend Engineer (Svelte/SvelteKit)
   - Infrastructure Engineer (Docker, CI/CD)
   - Automation Tester (unit + integration tests)
   - Customer Support (docs)
7. **E2E Tester** → Validate workflows
8. **Reviewer** → Final QA gate
9. **EXIT:** Reviewed code + docs, merged per policy or escalated to a person

### Single Agent (Debugging)

```bash
# Just product requirements
claude "Run product-manager agent only"

# Just analyze
claude "Run analyzer agent only with project.config.json"

# Just software architecture
claude "Run software-architect agent with analyzer output"

# Test backend engineer
claude "Run backend-engineer agent with architect output"
```

### Parallel Execution Strategy

Builders 5-10 run simultaneously (0 token cost):
- All builders read from same Architect + Platform Architect output
- Each builder returns a list of the files it would write, with descriptions. Writing the code into a repository, a branch and a pull request is not built yet (F6 and T1 in `docs/NEXT-CAPABILITIES.md`)
- All builders output valid=true before proceeding to testers
- Testers run together, then Reviewer gates final output

### Manual Agent Flow

```bash
# Step 1: Product Manager
claude "Load product-manager.md agent. Input: user brief. Output: requirements"

# Step 2: Analyzer
claude "Load analyzer.md agent. Input: project.config.json + product output"

# Step 3: MCP Configurator
claude "Load mcp-configurator.md agent. Input: analyzer output"

# Step 4: Architects (parallel)
claude "Load software-architect.md and platform-architect.md agents"

# Step 5: UI Designer
claude "Load ui-designer.md agent. Input: product + architect outputs"

# Step 6-10: Run 5 builders in parallel
# (orchestration script triggers all at once)

# Step 11: E2E Tester
claude "Load e2e-tester.md agent. Input: all builder outputs"

# Step 12: Reviewer
claude "Load reviewer.md agent. Input: all builder + tester outputs"
```

## Extending the Factory

### Add a New Agent

1. Create file: `.claude/agents/my-agent.md`
2. Define Input, Output (JSON structure)
3. Reference in this CLAUDE.md workflow diagram
4. Call from command line or orchestration

### Add a New MCP Server

1. Create skill: `.claude/skills/mcp-myserver.md`
2. Update `project.config.json.mcp_servers` schema
3. Test with MCP Configurator

### Add a New Skill

Create `.claude/skills/my-skill.md` with reusable patterns:
- Code templates
- Configuration examples
- How builders use it

Builders load skills automatically based on project.config.json

## Configuration Files

- **CLAUDE.md** (this file) — Factory orchestration
- **.claude/settings.json** — Claude Code settings (model, context limit)
- **project.config.json** — Project specification (stack, features, MCP servers)
- **scripts/credentials.sh** — Secrets (gitignored)

## Troubleshooting

**Agent stuck or looping?**
- Check its `valid` flag
- Review JSON output structure
- Validate next_inputs match next agent's expected input

**MCP server won't connect?**
- Run `./scripts/validate-mcp.sh`
- Check credentials with `source scripts/credentials.sh && echo $GITHUB_TOKEN`
- Run `claude mcp list` to see configured servers

**Context window filling up?**
- Run `claude /context` to see context usage
- Disable unused MCP servers: `claude mcp remove <name>`
- Break workflow into smaller steps

**Builder generated bad code?**
- Check if architect output was clear
- Run reviewer agent to catch issues
- Loop back to builder with feedback

## Key Files

```
.claude/
├── CLAUDE.md (you are here)
├── settings.json
│
├── agents/
│   ├── product-manager.md         # Transform brief → requirements
│   ├── analyzer.md                # Detect tech stack & features
│   ├── alignment.md               # Question a person, return the design concept
│   ├── mcp-configurator.md        # Auto-setup services
│   ├── software-architect.md      # Design software layer
│   ├── platform-architect.md      # Design infrastructure
│   ├── ui-designer.md             # Design system & components
│   ├── backend-engineer.md        # Generate API server
│   ├── frontend-engineer.md       # Generate Svelte/SvelteKit
│   ├── infrastructure-engineer.md # Generate Docker, CI/CD
│   ├── automation-tester.md       # Generate unit+integration tests
│   ├── e2e-tester.md              # Generate workflow tests
│   ├── customer-support.md        # Generate docs
│   └── reviewer.md (QA Gate)      # Final validation
│
└── skills/
    ├── testing-patterns.md         # Unit, integration, E2E templates
    ├── ui-design-system.md         # Design tokens, components
    ├── documentation-patterns.md   # Help articles, API docs
    ├── backend-patterns.md
    ├── frontend-patterns.md
    └── infra-patterns.md

project.config.json
scripts/
├── setup-mcp.sh
├── validate-mcp.sh
└── credentials.sh.template
```

## Next Steps

1. Edit `project.config.json` with your project details
2. Create `scripts/credentials.sh` with real API keys
3. Run `./scripts/validate-mcp.sh` to verify setup
4. Execute: `claude "Run analyzer agent"`
5. Review output, proceed through workflow

Good luck! 🚀

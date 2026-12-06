# Core Principles Skill

Five principles shape how the factory works and what every project built with it is held to. Each one below says what it means in practice, where it is enforced, and what is not enforced yet. A rule that only lives in a prompt is a request; a rule in code is a guarantee. This page is honest about which is which.

## 1. Human-centric augmentation over total automation

The factory augments people. It does not replace their judgement, and it does not ask them to trust it.

| Rule | Enforced by | Status |
|---|---|---|
| People are the strategic directors; agents are tactical executors | Agents never approve a PR; a person decides what is worth doing (what is labelled ready, the mission, the plan) and merges anything on a protected path; `needs_human` pauses a run | Built |
| Adversarial scepticism about generated code | The reviewer must list what it tried to find wrong (`review.challenges`) and what it could not check; the contract rejects a review without it | Built |
| Approval checkpoints before critical actions | A person approves the architect's plan before anything is built, by default (`FACTORY_PLAN_APPROVAL=0` skips it); a person merges when the policy needs one: a protected path (security, money, data, workflows, CI, the declarations), the `needs-human` label, a reviewer who did not approve, CI not green, a failed merge. Otherwise agents merge after the review cycle, and the question to a person is put at the top of the PR | Built. The review cycle is the factory's own reviewer plus CI until the independent AI review exists, so the protected paths carry the weight |
| Care in every layer, including the unseen ones | Builder and reviewer prompts name errors, logs, migrations and comments that say why | Prompt only |
| Autonomy is bounded and visible | What agents may merge alone is written in `.factory/policy.json` (read from `main`); what needs a person is a protected path or a flag, never a guess; every escalation names its reason | Built |

## 2. Architectural integrity: deep modules and system health

Code is not cheap. Generating more of it into a mess makes the next change harder, and models do worse in messy codebases.

| Rule | Enforced by | Status |
|---|---|---|
| Deep modules with small stable interfaces | The plan must list `modules`, each with at most 7 interface entries, what it hides, and boundary tests; the parser rejects a plan without them; the reviewer checks code against them | Built (plan); review is prompt only |
| Shared code is framework-agnostic | Plan modules say `layer: core` or `adapter`; the core is plain TypeScript that imports no framework and nothing outside the project, and adapters import it; `npm run boundaries:check` (`.factory/boundaries.ts`) fails on a framework or an outside package in the core; the plan summary shows the layers | Built (check and plan); only runs on built code, which waits for change mode |
| Write it yourself; import little | The default frontend is SvelteKit with Tailwind and Svelte's own state, no other UI libraries; plans list `new_dependencies` with why and the in-house alternative, builders list `dependencies_added`, the reviewer challenges each; the core may import nothing from outside unless named in `boundaries.allow` | Plan shape built; the judgement is prompt only |
| Few dependencies, kept current | Each package is upkeep for the life of the project: plans list `new_dependencies` with why in-house lost, `dependency_budget` caps the count (`project.deps` in `npm run verify` warns), and Dependabot opens a grouped weekly update pull request (`.github/dependabot.yml`) while a weekly review (`.github/workflows/dependency-review.yml`) audits and checks pinned MCP versions and keeps one issue open | Built (config, workflow, count); the workflow has not run yet, and a person merges the updates |
| CSS does not grow without limit | Utilities first, tokens in `@theme`, repeated patterns become components; `npm run css:check` (`templates/web-app/scripts/css-budget.cjs`) fails on hand-written CSS over budget, long `<style>` blocks, duplicate rules and heavy `@apply`; `project.css` in `npm run verify` runs it; a budget is never raised to pass | Built (check); runs on built code, which waits for change mode |
| One model of the domain | The project defines its own entities, states, invariants and constraints in the glossary page (`## Model`), each entity a glossary term, built with `/ontology` and checked by `npm run model:check` and `project.model`; required before a run for a project with a user-facing feature; handed to the agents that design, build, test and judge the domain, named by plans (`entities`, `invariants`, `model_changes`), tested per invariant (`invariant_tests`) and shown to the reviewer as `modelCheck`; compared with the core code (`model:code-check`), changed only by a person's merge (protected glossary) and watched for drift weekly (`docs/ONTOLOGY.md`) | Built (format, check, requirement, agents, plans, tests, code check, drift); code check not yet run on real code; benefit not yet measured (O6) |
| Controls are not crowded or overlapped | `templates/web-app/UI-RULES.md` is handed to the frontend engineer, e2e tester and reviewer (`ui_rules`); `npm run layout:guard` reads the real page (5 widths, every theme, 3 text sizes, worst-case content) and fails naming both elements and the gap; a layout fix needs `npm run layout:prove` output (FAIL on old, PASS on fix); `compat:check` gates CSS against `browser_targets`; the gate rejects relaxed limits, skipped tests, scratch files and author-changing hooks (`.factory/gate/layout.ts`); `project.layout` in `npm run verify` checks a project has it | Built (guard, proof text gate, compat, gate rules); Chromium only; runs on built code, which waits for change mode (`.claude/skills/layout-guard.md`) |
| Developer experience is automated | Prettier sorts classes and imports, ESLint, a pre-commit hook, `check:all` shared with CI, `doctor`, `.env.example`, compose for dependencies (`templates/web-app/`, `.claude/skills/developer-experience.md`); `project.devex` in `npm run verify` checks a project has them; the reviewer asks for them | Built (template, check); the builders that copy it wait for change mode |
| Small steps | A plan phase has at most 15 files and must carry an automated check; a phase with no test file shows "No test file is planned" to the person approving | Built |
| Features and futures | The plan must say what refactoring, simplification or de-duplication it saw (`futures`, empty when none) and shows it to the person approving | Built; nothing yet alternates feature and future work on the board |
| Not a spec compiler | The factory keeps the plan and the code both under review, and has a change mode on its list (`docs/NEXT-CAPABILITIES.md`) so existing code is changed and not regenerated | Change mode not built |

## 3. Alignment, shared understanding, co-evolution

| Rule | Enforced by | Status |
|---|---|---|
| Reach shared understanding before planning ("grill me") | `/grill` walks the design tree with a person, writes the decisions as wiki records and the dialogue as a linked page (`.claude/skills/grill.md`); the product manager asks with `needs_human` when a brief is ambiguous | Interactive command built; the pipeline alignment stage asks, returns a concept a person confirms and hands it to the architect (the plan cites it, and the dialogue and decisions are drafted as wiki pages) |
| A ubiquitous language | The glossary in `docs/wiki/glossary.md`, decided after character and look and feel (`/language`, `.claude/skills/ubiquitous-language.md`); a current glossary is handed to the agents, who must use its terms and avoid the listed words; the reviewer is shown every avoided word that appears | Built |
| Tools and human systems co-evolve | The plan must list `assumed_changes` (roles, workflows, skills, protocols the plan depends on), and the person approving sees them; the reviewer does not approve work that depends on a change nobody agreed to | Built |

## 4. Tight feedback loops and continuous learning

| Rule | Enforced by | Status |
|---|---|---|
| Small testable steps; test first | Plan phases are small and carry a check; builders write each module's boundary tests with its code | Prompt and plan shape. The agents cannot run code, so nothing in the pipeline runs the tests before review (see the contradictions in `docs/NEXT-CAPABILITIES.md`) |
| Learning over one-shot specification | The loop is plan, approve, build, review, learn; mission signals are read after release (planned) | Partly built |
| A dynamic knowledge repository | The wiki (`.claude/skills/wiki.md`): structured, hyperlinked, every page with Status, Last verified and Sources; decisions and dialogue are captured as pages; `wiki:check` warns about long pages that link to nothing | Built |

## 5. Value beyond superficial metrics

| Rule | Enforced by | Status |
|---|---|---|
| Measure the mission, not output | Mission signals are about what users do; the mission check warns on a signal that counts our own output (lines of code, commits, pull requests, tokens, velocity); the product manager is told the same | Built |
| Do not trust what is easy to count | The reviewer is told never to treat volume, token spend or coverage percentage as evidence of value; coverage is a floor, not a target | Prompt only |
| Unquantifiable qualities count | The character and look and feel declare delight, care and feel as values and moments; the product manager adds a sentence on the quality that cannot be counted | Built |
| Cost is a limit, not a goal | `FACTORY_MAX_TOKENS` stops a runaway; `report:usage` shows cost and is not a productivity measure | Built |

## Using this page

- Starting a project: decide the mission, then character, then look and feel, then the language (`/mission`, `/character`, `/lookfeel`, `/language`), then run `/grill` on the first piece of work.
- Reviewing work: ask whether each principle's rule held, and read the status column honestly. "Prompt only" means a person should check.
- Changing a principle's enforcement is a PR with a reason, merged by a person.

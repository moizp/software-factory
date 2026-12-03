# Project ontology (domain model)

Each project that uses the factory defines its own small model of its world, next to its vocabulary, as part of setting the factory up. This page says what that gives, what is built, and the plan to finish it.

## Why

The factory's agents run apart and meet only through JSON handoffs. The glossary gives them the same words; it does not tell them how the things behave. A model written down once gives them, and the people who review their work, something concrete to design, build, test and check against:

| Part | Example | Used for |
|---|---|---|
| Entities and relations | an Invoice belongs to one Customer and has many Lines | the architect's schema and API, so names and shapes agree across layers |
| States and moves | draft > sent > paid; never paid > draft | the state machine builders write and the cases testers cover |
| Invariants | a sent Invoice's total never changes | a test per invariant, and what the reviewer reads the diff against |
| Constraints | only a User of a Customer may void its Invoice; a free-plan Customer has at most five Users | tests of who may do what and of limits, and the reviewer's security check |
| Events | `invoice.sent` | the same names in the e2e tests and the support docs |

It is deliberately small and plain text (tables and sentences in the glossary page). Not RDF, OWL, a reasoner or a graph database: agents read text, the checks read the same text, and anything heavier is upkeep against the few-dependencies principle. It grows a slice at a time with `/grill` and the glossary; a model written whole before any code would be the spec compiler the factory rejects.

## Built (O1)

- Format: the `## Model` section of `docs/wiki/glossary.md` (`.claude/skills/ontology.md`), template in `templates/project/docs/wiki/glossary.md`.
- Parser and checks: `.factory/model.ts`. Every entity is a glossary term and not an avoided word; relations point to entities; states, moves and events refer to things that exist; every rule names an entity; size limits; placeholders rejected; unreachable states flagged.
- `npm run model:check` (`--json` shows what agents would receive), the `project.model` row in `npm run verify`, and `/ontology`, the interview that builds it with the people who know the domain.
- Setup: a step after `/language` in `docs/GETTING-STARTED.md`.

## Built (O2): part of setup, required for a project with a user-facing feature

- **When it is required** (`modelRequirement` in `.factory/model.ts`), in this order: `FACTORY_REQUIRE_MODEL=1` or `=0`; then `require_model` (true or false) in `project.config.json`; then the default, which is required when the project has declared a look and feel (`LOOKFEEL.md`, the way a project says it has a UI) and not required otherwise.
- **A run stops before any agent when** a model is required and the glossary has none, has no `## Model` section, or is still a draft. A model that does not parse always stops a run, required or not. Not required and missing is a note, and the run carries on. The model is checked, not yet handed to the agents (O3).
- **`npm run verify`:** `project.model` fails when a model is required and missing or a draft, warns when the glossary is current and has no model, and skips while the glossary is a draft and nothing is required. Its `next` step names `/ontology`.
- **Setup guide and `/grill`:** `docs/GETTING-STARTED.md` lists the step and when it is required; `/grill` records the things, steps and rules a design conversation reveals as draft model entries, only as the user stated them.

## Built (O3): the agents work from the model

- **Who is handed it.** `domain_model` (compact lines: entities with fields and relations, states and moves, invariants, constraints, events; at most 30 entities and 20 rules) goes to the product manager, the software architect, backend and frontend engineers, the automation and e2e testers and the reviewer. Not to the analyzer, infrastructure engineer or customer support. The product manager writes requirements in the model's entities and states, checks features against its invariants and constraints, and asks a person (`needs_human`) about what the model lacks rather than inventing it. It sits in a fixed place in the input after `language`, is never shortened, and an unusable or missing model changes nothing for a project without one.
- **Plans name what they touch.** With a model, each phase lists `entities` and `invariants` (and optionally `constraints`), `[]` for groundwork. The parser rejects a name the model lacks. If the work needs something new, the plan lists it under `model_changes` (`kind`, `name`, `why`) and the person sees it at plan approval: the plan never changes the model, a pull request does.
- **Tests per invariant.** The automation tester returns `invariant_tests`, one `{invariant, test_file}` per invariant the plan touches, and is re-asked until each touched invariant has a test file. The e2e tester builds journeys from states and moves, and tries the moves the model does not allow.
- **The reviewer gets a `modelCheck`** (as it gets `planCheck`): what the plan touches, the touched invariants with no named test, and the model changes the plan proposed. It reads the builders' output against `domain_model`; it cannot run code and says what it could not verify.
- **Builders** use the model's names, states and moves exactly, add none, and ask (`needs_human`) when a rule is missing.
- **What is still prompt, not check:** that builders follow the model is judged by the reviewer, not machine-checked, until O4 compares code with the model.

## Built (O4): the code is compared with the model

`npm run model:code-check` (and `project.model-code` in `npm run verify`) reads the core layer's TypeScript (found as for `boundaries:check`, `src/lib/core/**` by default; tests and components left out) with the TypeScript parser and runs nothing. It is narrow on purpose, so what it reports is worth reading:

- **States:** a union or enum named `<Entity>Status` or `<Entity>State` is compared with the entity's states. A state the code has and the model lacks is an **error**; a model state no type has is a warning.
- **Moves:** a transition table named `<entity>Transitions` or `<entity>Moves` (`{ draft: ['sent'] }`) is compared with the entity's moves. A move the code allows and the model does not is an **error**; a model move the table lacks is a warning.
- **Events:** a string `'invoice.refunded'` about an entity that the model does not list as an event is a warning.
- **Words:** an exported name that uses a word the glossary says to avoid (`BillRun`, `clientTotal`) is a warning.
- **Fields:** the key fields the model names for an entity should be properties of its type (a warning).

An error fails the check; warnings are for reading. It has not been run on a real project's code yet (the pipeline produces no code until F6); it is tested on fixtures. The orchestrator will run it on the worktree once builders write code.

## Built (O5): keeping it true

- **Changes are reviewed by a person.** `docs/wiki/glossary.md` is in the policy's protected paths, so a pull request that changes the model or the terms always needs a person to merge it, even though it is a markdown file that the "docs only" rule would otherwise let agents merge. Any developer may open one (decision 3). The policy is read from `main`, so this applies to pull requests after the one that added it.
- **A weekly job reports drift.** `.github/workflows/model-drift.yml` runs `npm run model:drift` on Tuesdays and on demand. It reports a model not verified for longer than `FACTORY_WIKI_STALE_DAYS` (the wiki's limit), differences between the code and the model (O4), a missing or draft model when one is required, and an unusable one. It keeps one issue labelled `model-drift` open while anything needs attention and closes it when nothing does.
- **`/ontology` can start from the code:** run it on an existing project and it lists what the code has that the model lacks, and the reverse, before asking anything.

## Setup: the person defines vocabulary and model

The order, each checked against the one before: `/mission`, `/character`, `/lookfeel`, `/language`, `/ontology`, then `npm run verify`. The glossary comes first because every entity is a term; the mission comes first because words and things are chosen against it. A person answers; an agent proposes from the code, the schema and the brief, and writes what the person confirms. Nothing in the model is an agent's invention: when a rule is unclear the agent asks, and `Status: current` is set only by the person.

## Plan to finish it

Each step is its own pull request, small, tests first. Protected paths (`.factory/**`, `.claude/**`, `templates/**`, `package.json`) mean a person merges each one.

| Step | What | Done when |
|---|---|---|
| O1 | Format, parser, check, `/ontology`, template, verify row (this change) | `npm run model:check` passes a good page and fails a broken one, and `project.model` shows in `npm run verify` |
| O2 | Make it part of setup, required once the project has a user-facing feature (decision 1). **Built:** `modelRequirement`, a run that stops without a current model when one is required, `project.model` as a warning (or a failure when required), the setup guide, and `/grill` drafting model entries | a project with a current glossary and no model is told so by `npm run verify`, and a required-model run refuses to start without one |
| O3 | **Built.** Hand it to the agents. `domain_model` goes (protected, in a fixed place) to the product manager, architect, backend and frontend engineers, both testers and the reviewer. The plan's phases name the `entities` and `invariants` they touch, and the parser rejects a name the model lacks unless the plan lists it under `model_changes`, which the person sees at plan approval. The automation tester returns `invariant_tests` (invariant id to test file). The reviewer gets a `modelCheck` of which touched invariants have a test, as it gets `planCheck` | a plan that touches an unknown entity is sent back; a touched invariant with no test is shown to the reviewer; the mock run shows each agent receiving the model |
| O4 | **Built.** Check the code. `npm run model:code-check` compares names in the core layer (types, state unions, event names) with the model and reports an entity or a state the model does not have, and a move the code allows that the model does not. Starts narrow: TypeScript in `src/lib/core`, as `boundaries:check` does | a state added in code without the model fails the check; runs once builders write real code (F6, T1) |
| O5 | **Built.** Keep it true. A change to the model goes through a pull request that any developer on the project may make and a person merges (`docs/wiki/glossary.md` is added to the policy's protected paths, decision 3); a weekly sweep compares the model with the code and the wiki's `Last verified` date and opens one issue while they disagree; `/ontology` can start from the code and list what drifted | an agent cannot edit the rules it is judged by, and a stale model is reported without anyone asking |
| O6 | Measure it. On one real project build the same feature with and without the model, and compare the reviewer's findings about names, states and rules, the plan changes a person asked for, and tokens | a written result in the project's wiki; keep or drop the capability on that evidence, not on belief |

## Decisions (settled 2 December 2026)

1. **Required by default for new projects once a project has a user-facing feature;** optional for a library or a tool with no user-facing part. O2 builds this: a run with `FACTORY_REQUIRE_MODEL=1` refuses to start without a current model, and the setup guide sets it for a project with a UI.
2. **The model stays in the glossary page** (`## Model` in `docs/wiki/glossary.md`): one Status, one review. Split it out only if the page passes about 300 lines.
3. **Any developer using the factory may make or approve a change to the model.** There is no owner-only gate. A change is a pull request, and a person (any developer on the project) merges it; agents never approve or merge one (O5 adds the glossary to the protected paths so that holds).
4. **The section is called Constraints, not Permissions,** because the rules are wider than who may do what. It stays in the format, optional. See below.

## What "constraints" means here

A constraint is a rule the project must obey on what it may do or allow, written as one sentence naming an entity, that no single entity's invariant covers. Three kinds, with examples:

- **Who may do what:** "Only a User of a Customer may void that Customer's Invoice." "A Reader may not edit a Chapter."
- **Limits and quotas:** "A Customer on the free plan may have at most five Users."
- **Retention and regulation:** "An Invoice is kept for seven years after it is paid." "Personal data of a User is deleted within 30 days of a request."

It is not a file permission, a GitHub permission or what Claude may do. The difference from an invariant: an invariant says what is always true of an entity's data ("a sent Invoice's total never changes"); a constraint says what the project must allow or refuse. Constraints give tests (who can see or change what, what happens at the limit) and the reviewer's security check something concrete to check, and they keep the same rule from being invented differently in the API, the UI and the tests. A project with one kind of user, no plans and no regulation can leave the section empty; a project with roles, teams, tenants, plans or regulation should fill it in early, because those are the rules that hurt most when guessed.

## Risks

- **Rot.** A model nobody updates becomes a wrong rule that agents obey. O5 exists for this; until then `Last verified` and the stale-page check in `npm run wiki:check` are the guard.
- **Over-modelling.** Thirty entities is the limit and "could a test or a review fail on it?" is the test. Leave the rest to the wiki.
- **False confidence.** A model is a person's account of the domain, not the domain. The reviewer still judges; the model narrows what it checks.
- **Token cost.** About a page, handed to six agents. O3 sets a budget for it and measures real use with `npm run report:usage`.
- **Agents inventing rules.** The interview asks, offers suggestions and never fills a rule the person did not state; `Status: current` is a person's decision.

## Not verified

The benefit. Nothing here has run against a real project with real agents; O6 is how it gets measured. The format has been exercised only on an invoicing example in tests.

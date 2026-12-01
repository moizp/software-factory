# Project ontology (domain model)

Each project that uses the factory defines its own small model of its world, next to its vocabulary, as part of setting the factory up. This page says what that gives, what is built, and the plan to finish it.

## Why

The factory's agents run apart and meet only through JSON handoffs. The glossary gives them the same words; it does not tell them how the things behave. A model written down once gives them, and the people who review their work, something concrete to design, build, test and check against:

| Part | Example | Used for |
|---|---|---|
| Entities and relations | an Invoice belongs to one Customer and has many Lines | the architect's schema and API, so names and shapes agree across layers |
| States and moves | draft > sent > paid; never paid > draft | the state machine builders write and the cases testers cover |
| Invariants | a sent Invoice's total never changes | a test per invariant, and what the reviewer reads the diff against |
| Permissions | only a User of a Customer may void its Invoice | the reviewer's security check |
| Events | `invoice.sent` | the same names in the e2e tests and the support docs |

It is deliberately small and plain text (tables and sentences in the glossary page). Not RDF, OWL, a reasoner or a graph database: agents read text, the checks read the same text, and anything heavier is upkeep against the few-dependencies principle. It grows a slice at a time with `/grill` and the glossary; a model written whole before any code would be the spec compiler the factory rejects.

## Built (O1)

- Format: the `## Model` section of `docs/wiki/glossary.md` (`.claude/skills/ontology.md`), template in `templates/project/docs/wiki/glossary.md`.
- Parser and checks: `.factory/model.ts`. Every entity is a glossary term and not an avoided word; relations point to entities; states, moves and events refer to things that exist; every rule names an entity; size limits; placeholders rejected; unreachable states flagged.
- `npm run model:check` (`--json` shows what agents would receive), the `project.model` row in `npm run verify`, and `/ontology`, the interview that builds it with the people who know the domain.
- Setup: a step after `/language` in `docs/GETTING-STARTED.md`. Not yet required.

## Setup: the person defines vocabulary and model

The order, each checked against the one before: `/mission`, `/character`, `/lookfeel`, `/language`, `/ontology`, then `npm run verify`. The glossary comes first because every entity is a term; the mission comes first because words and things are chosen against it. A person answers; an agent proposes from the code, the schema and the brief, and writes what the person confirms. Nothing in the model is an agent's invention: when a rule is unclear the agent asks, and `Status: current` is set only by the person.

## Plan to finish it

Each step is its own pull request, small, tests first. Protected paths (`.factory/**`, `.claude/**`, `templates/**`, `package.json`) mean a person merges each one.

| Step | What | Done when |
|---|---|---|
| O1 | Format, parser, check, `/ontology`, template, verify row (this change) | `npm run model:check` passes a good page and fails a broken one, and `project.model` shows in `npm run verify` |
| O2 | Make it part of setup. `FACTORY_REQUIRE_MODEL=1` (as for the glossary) stops a run without a current model; `project.model` becomes a warning, not a skip, once the glossary is current; the setup guide and the next steps in `npm run verify` list it; `/grill` offers to draft entities when it finds a domain question | a project with a current glossary and no model is told so by `npm run verify`, and a required-model run refuses to start without one |
| O3 | Hand it to the agents. `domain_model` goes (protected, in a fixed place) to the architect, backend and frontend engineers, both testers and the reviewer, within their token budgets. The plan's phases name the `entities` and `invariants` they touch, and the parser rejects an id the model lacks unless the plan lists it under `model_changes`, which the person sees at plan approval. The automation tester returns `invariant_tests` (invariant id to test file). The reviewer gets a `modelCheck` of which touched invariants have a test, as it gets `planCheck` | a plan that touches an unknown entity is sent back; a touched invariant with no test is shown to the reviewer; the mock run shows each agent receiving the model |
| O4 | Check the code. `npm run model:code-check` compares names in the core layer (types, state unions, event names) with the model and reports an entity or a state the model does not have, and a move the code allows that the model does not. Starts narrow: TypeScript in `src/lib/core`, as `boundaries:check` does | a state added in code without the model fails the check; runs once builders write real code (F6, T1) |
| O5 | Keep it true. A change to the model goes through a pull request a person merges (`docs/wiki/glossary.md` is added to the policy's protected paths); a weekly sweep compares the model with the code and the wiki's `Last verified` date and opens one issue while they disagree; `/ontology` can start from the code and list what drifted | an agent cannot edit the rules it is judged by, and a stale model is reported without anyone asking |
| O6 | Measure it. On one real project build the same feature with and without the model, and compare the reviewer's findings about names, states and rules, the plan changes a person asked for, and tokens | a written result in the project's wiki; keep or drop the capability on that evidence, not on belief |

## Decisions for the owner

- Required by default for new projects, or optional with a warning? (Recommended: required once a project has a user-facing feature; optional for a library.)
- Stay in the glossary page, or a separate `docs/wiki/model.md`? (Recommended: stay, so there is one Status and one review; split only if the page passes about 300 lines.)
- Who approves a change to the model: the project owner only, or any code owner?
- Is `permissions` worth the cost at first, or start with entities, states and invariants? (Kept in the format, optional.)

## Risks

- **Rot.** A model nobody updates becomes a wrong rule that agents obey. O5 exists for this; until then `Last verified` and the stale-page check in `npm run wiki:check` are the guard.
- **Over-modelling.** Thirty entities is the limit and "could a test or a review fail on it?" is the test. Leave the rest to the wiki.
- **False confidence.** A model is a person's account of the domain, not the domain. The reviewer still judges; the model narrows what it checks.
- **Token cost.** About a page, handed to six agents. O3 sets a budget for it and measures real use with `npm run report:usage`.
- **Agents inventing rules.** The interview asks, offers suggestions and never fills a rule the person did not state; `Status: current` is a person's decision.

## Not verified

The benefit. Nothing here has run against a real project with real agents; O6 is how it gets measured. The format has been exercised only on an invoicing example in tests.

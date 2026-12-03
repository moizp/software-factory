# Ontology Skill

A project has a small model of its own world: the things it is about, how they relate, the steps they pass through, what must always hold, who may do what. Developers, domain experts and agents read the same model, so a plan, a test and a review can fail against something written down. It is the second half of the glossary: the terms say what each word means, the model says how the things behave. Decide it after the glossary and before the first plan. The plan for the whole capability is `docs/ONTOLOGY.md`.

## Where it lives

The `## Model` section of `docs/wiki/glossary.md`, in the same page as `## Terms`, so there is one document and one Status. Start from `templates/project/docs/wiki/glossary.md`. Check it with `npm run model:check` (and `npm run language:check`, `npm run wiki:check`). Write it with `/ontology`.

```markdown
## Model

### Entities

| Entity | Key fields | Relations |
|---|---|---|
| Customer | name | has many Invoice |
| Invoice | number, total, due date | belongs to one Customer; has many Line |
| Line | description, amount | belongs to one Invoice |

### States

| Entity | States | Moves |
|---|---|---|
| Invoice | draft, sent, paid, void | draft > sent; sent > paid; sent > void; draft > void |

### Invariants

- I1: A sent Invoice's total never changes.
- I2: The total of an Invoice is the sum of its Line amounts.

### Constraints

- C1: Only a User of a Customer may void that Customer's Invoice.
- C2: A Customer on the free plan may have at most five Users.

### Events

| Event | Happens when |
|---|---|
| invoice.sent | An Invoice moves from draft to sent |
```

## Rules

- **Every entity is a glossary term.** Add the term first (one meaning, the words to avoid). The check fails on an entity that is not a term, or that is a word the glossary says to avoid.
- **Relations name a verb, a cardinality and an entity:** `<verb> one|many|zero or one <Entity>`. The target must be an entity of the model.
- **States are for things with steps.** The first state is where it starts. Every move is `from > to` between listed states, and a move not listed is not allowed. A state nothing leads to is flagged.
- **A rule names the entity it is about,** has a unique id (`I` for invariants, `C` for constraints), and is one sentence of 15 to 240 characters. If a test or a review could not fail on it, leave it out.
- **Constraints are rules the project must obey on what it may do or allow,** that no single entity's invariant covers: who may do what ("Only a User of a Customer may void that Customer's Invoice"), limits and quotas, retention, regulation. They are not file or tool permissions. Leave the section empty if there are none; a project with roles, teams, tenants, plans or regulation should fill it in early, because those are the rules that hurt most when guessed. An invariant says what is always true of an entity's data; a constraint says what the project must allow or refuse.
- **Events are `entity.verb`,** lower case, starting with an entity of the model.
- **Small.** At most 30 entities, 12 states per entity, 40 rules. A model is what a plan needs, not a picture of everything.
- **Only a verified model is a rule.** `Status: draft` is a note; set `Status: current` when the people who know the domain confirm the glossary and the model.
- **Any developer on the project may propose or approve a change to the model,** by pull request; agents never approve or merge one.
- **People decide it, not agents.** An agent may suggest entities it found in code or a schema; it never invents a business rule. When a rule is unclear, ask (`/grill`).
- **No tools beyond text.** Not RDF, OWL or a graph database: agents read tables and sentences, and the checks read the same.

## How development follows it

| Where | What happens | Status |
|---|---|---|
| `npm run model:check`, `project.model` in `npm run verify` | the section parses, every entity is a term, relations and moves refer to things that exist | Built |
| Setup (`docs/GETTING-STARTED.md`) | `/ontology` is a step after `/language`; required before a run when the project has a user-facing feature (`docs/ONTOLOGY.md`, O2) | Built |
| Agents | `domain_model` is handed to the product manager, architect, backend and frontend engineers, both testers and the reviewer | Built (O3 in `docs/ONTOLOGY.md`) |
| Plans | phases name the `entities` and `invariants` they touch; what the model lacks goes under `model_changes` for a person | Built (O3) |
| Tests and review | the tester names a test per invariant a phase touches (`invariant_tests`); the reviewer gets a `modelCheck` and reads the output against the model | Built (O3); the reading is prompt, not a check |
| Code | states, moves, events, avoided words and key fields in the core code are compared with the model (`npm run model:code-check`, `project.model-code`); a state or move the model lacks is an error | Built (O4); tested on fixtures, not yet run on a project's real code |
| Changes | `docs/wiki/glossary.md` is a protected path, so a person merges every change to the model; a weekly job (`.github/workflows/model-drift.yml`, `npm run model:drift`) opens one issue while the model is stale or the code differs | Built (O5) |

---
description: Build or revise the project's domain model (its ontology) with the people who know the domain
argument-hint: [what to add or change]
allowed-tools: Read, Write, Edit, Glob, Grep, Bash(npm run model:*), Bash(npm run language:*), Bash(npm run wiki:*), Bash(git branch:*), Bash(git status:*)
---

Help the user decide the project's domain model, following `.claude/skills/ontology.md`. Notes from the user: $ARGUMENTS

Current branch: !`git branch --show-current`

0. **If the project already has code,** run `npm run model:code-check` and `npm run model:drift` first. What the code has that the model lacks (states, moves, events) and the reverse are the first questions to put to the user; do not change the model to match the code without asking, because the code may be the thing that is wrong.
1. **Read what exists.** `docs/wiki/glossary.md` (its `## Terms` and `## Model`), `MISSION.md`, the product copy, and names in the code, schema and API. If the glossary has no usable terms, run `/language` first: every entity must be a term. If the mission does not exist, send the user to `/mission`.
2. **Find the things by asking.** One question at a time, in the user's words: what are the main things the business keeps track of; which of them does a person create, change or finish; how do they connect (one or many); which things have a life with steps. Offer entities you found in the code or schema as suggestions and ask which are right. Never invent a business rule.
3. **Entities.** For each: a term from the glossary (add it there first if it is missing), its key fields, and its relations as `<verb> one|many|zero or one <Entity>`.
4. **States.** Only for things that move through steps. List the states (the first is where it starts) and the allowed moves as `from > to`. Anything not listed is not allowed; ask about the moves nobody has mentioned.
5. **Invariants and constraints.** Ask: what must never be false about a thing's data (invariants, `I1`); and what rules the project must obey on what it may do or allow, such as who may do what, limits and quotas, how long things are kept, regulation (constraints, `C1`). A constraint is a business or legal rule in the project's own domain, not a file or tool permission; skip the section when there are none. One sentence each, naming the entity, ids `I1`, `I2` and `C1`, `C2`. Keep only what a test or a review could fail on.
6. **Events.** Only those other parts will care about, named `entity.verb`.
7. **Write it** under `## Model` in `docs/wiki/glossary.md`, keep `Sources:` and the date honest, and set `Status: current` only once the user confirms the glossary and the model. A draft is not given to the agents.
8. **Check:** `npm run language:check`, `npm run model:check`, then `npm run wiki -- index --write` and `npm run wiki:check`. Fix every error; read each piece of advice to the user.
9. **Say what is not settled:** entities you were unsure of, rules the user could not state, moves still to ask about. Do not guess them.
10. **Do not commit or merge it.** If asked for a PR, use `/commit` and `/describe-pr`; a change to the model is a change to the project's rules, so a person merges it.
11. **Report** the entities, states and rules written, what you asked, and what is left as a draft.

# Glossary

Status: draft
Last verified: 2026-10-19
Sources: <the code, the product copy, the people who use the words>

The words this project uses for its own things, and what each means here, so a person or an agent reads them the same way.

## Terms

<!-- Once Status is current, the agents are given these terms and told never to use the words under Avoid. One meaning per term; at least three terms. -->
| Term | Means | Avoid | Not to be confused with |
|---|---|---|---|
| <Term> | <One sentence> | <Synonyms nobody should use, separated by commas> | <A neighbouring term> |

## Model

<!-- The domain model: the things this project is about, how they relate, the states they pass through, and what must always hold. Every entity must be a term above. Once Status is current, the agents are given this model, and testers and the reviewer check work against it. Keep it small: only what a plan, a test or a review could fail on. Run /ontology to build it with the people who know the domain. -->

### Entities

| Entity | Key fields | Relations |
|---|---|---|
| <Entity> | <fields that identify it, and any a rule needs> | <belongs to one Entity; has many Entity> |

### States

<!-- Only for things that move through states. The first state is where it starts. Any move not listed is not allowed. -->
| Entity | States | Moves |
|---|---|---|
| <Entity> | <first, second, third> | <first > second; second > third> |

### Invariants

<!-- What must always be true. One sentence, naming the entity it is about. Ids start with I. -->
- I1: <An Entity's field never changes after a state.>

### Constraints

<!-- Rules the project must obey on what it may do or allow, that no single entity's invariant covers: who may do what, limits and quotas, retention, regulation. Each names an entity. Leave empty if there are none. Ids start with C. -->
- C1: <Only a role may do something to an Entity.>

### Events

<!-- Something that happened, named entity.verb in lower case. -->
| Event | Happens when |
|---|---|
| <entity.verb> | <An Entity moves from one state to another> |

# Change mode (F6 and T1)

Today a run produces JSON, not code: builders return the files they would write, nothing creates a branch or a commit, and the reviewer reads descriptions. Change mode is how the factory changes existing code for real, one small reviewed step at a time. This page is the plan and where it stands; the capability list is `docs/NEXT-CAPABILITIES.md` (M4).

## Decisions (owner, 3 December 2026)

1. **Build F6 now,** before M0 and G1 (the earlier order was M0, then G1, then F6). M0 is still the cheapest way to find bugs that tests cannot, and F6 builds on pieces that have never run for real.
2. **The first slices give no agent any tool.** F6-1 to F6-3 are plain code and tests.
3. **Answers to the four security questions the spike left open** (`docs/NEXT-CAPABILITIES.md`, phase 2 spike), which F6-4 must satisfy before a builder is given tools:
   1. *What can the builder read?* Do not rely on tool permission rules alone. The builder runs in an OS-level sandbox (the ephemeral cloud job, or a Railway sandbox, `docs/CLOUD-RUNNERS.md` section 7) where only its worktree is writable, and a test shows that reading outside it fails.
   2. *What does it inherit?* An explicit allowlist of environment variables (PATH, LANG, a temporary HOME, the one model credential) and no GitHub token.
   3. *Untrusted issue text?* The issue is quoted data. The builder gets no shell and no network tool. Whatever it writes reaches the repository only as a patch, and the patch is applied only to files the approved plan lists and never to a protected path (built in F6-1).
   4. *Real gates in the loop?* F6-3 runs the real set in the worktree, tested on a fixture project.

## Slices

Each is its own small pull request, tests first.

| Slice | What | Status |
|---|---|---|
| F6-1 | `.factory/change/worktree.ts`: a git worktree per run from the base branch; apply a patch only if it is plain text, lists only planned files and touches no protected path (read from the base branch's policy), all or nothing; commit as the project's `git_identity` with hooks off; the real diff against the base | Built |
| F6-2 | `.factory/change/sandbox.ts`: the builder's environment built from an allowlist (PATH, LANG and a few more, a temporary HOME, and only the model credential asked for; never a GitHub token, never `NODE_OPTIONS`), and `wrapCommand`, which runs a command in bubblewrap with only the worktree and HOME writable, the system directories read-only, a few files for DNS and TLS, a private `/tmp`, the environment cleared and set again, and the network left on for the model API. No sandbox means no builder: there is no unconfined fallback. `FACTORY_SANDBOX=external` is the operator saying the whole run is already in a disposable, isolated environment (an ephemeral cloud job, a Railway sandbox) | Built |
| F6-3 | `.factory/change/gates.ts`: in the worktree, run the project's `check:all` (or each of its check scripts that exist), the factory checks passed in (`boundaries:check`, `model:code-check`) and the plan's `automated_checks`, each with a timeout, with only the environment it is given and an optional wrapper (the sandbox), and report which failed, how, and the last lines of output. A plan's check runs only if it is a plain `npm`, `npx` (a short list of tools) or `node --test` command: no shell syntax, no install that runs scripts. Nothing running is not a pass | Built |
| F6-4 | A builder with tools, confined as above, in the T1 loop: write a failing test, make it pass, run the gates after each step, stop at the plan phase's boundary, with an iteration cap that stops early when the same failure repeats (from `docs/archive/phase2-spike.patch`). `.factory/change/builder.ts`: `runPhase` takes one plan phase, lets the builder edit (Read, Write, Edit, Glob, Grep; no shell, no web), then the factory reverts every change outside the phase's files, to a protected path, a symlink, an executable or an oversize file, runs the gates, and commits as `git_identity` on a pass; a failure goes back as feedback until the cap (4) or the same failure twice. `claudeBuilder` runs `claude` through `wrapCommand`, `installDependencies` runs `npm ci --ignore-scripts` | Built, not run with a real model |
| F6-5a | `.factory/change/run.ts`: `runChange` builds a plan a person approved (it refuses an unapproved plan, a plan with no files or no automated check) phase by phase with `runPhase`, one commit per phase, stops at the first phase that cannot pass, and returns the real diff against the base, the manual checks and the tokens; `phaseGates` runs the project's checks plus the phase's own `automated_checks`; a token limit stops it before the next phase | Built |
| F6-5b | Publish: push the branch and open a pull request whose text carries the real diff summary, the gate results and the manual checks, as the project's identity, with the PR rules checked first. The push uses a token the builder never sees | Next |
| F6-5c | Read-only research agents that return `file:line` references, and the command that runs the whole change (`factory change <issue>`): research, plan, approval, `runChange`, publish | Needs F6-5b |
| F6-6 | The reviewer's input is the real diff, `model:code-check` runs on the worktree, and an end-to-end mock run | Needs F6-5 |

## What the tests show

- **F6-1** is tested with real git repositories: a patch that applies, one that does not, one that touches a protected path, a hook that would change the author.
- **F6-2** is tested with the real sandbox where bubblewrap works: inside it a command can read and write its worktree (the change is on the real disk), cannot read a file outside it or `/etc/passwd`, cannot write outside the worktree and HOME or into `/usr`, sees none of the parent's tokens, and has a private `/tmp`. That answers the first and second of the four questions for the sandbox itself.
- **F6-4** is tested with real git worktrees and a stand-in for `claude`: a change outside the plan or to a protected path is reverted and named in the feedback, a failing check comes back with its output, nothing changed and no check ran are not a pass, the same failure twice ends the loop early without a commit, a commit has the owner's identity, and in the real sandbox the stand-in writes its worktree, cannot read a secret outside it and does not see the parent's token. Moving `--tmpfs /tmp` before the read-only mounts also fixed a read-only mount under `/tmp` being hidden.
- **F6-5a** is tested with real git worktrees and mock builders: an unapproved or unbuildable plan is refused, phases build in order with one commit each as the owner, the first phase that cannot pass stops the run and later phases are not built, the token limit stops before the next phase, and `phaseGates` runs a phase's own checks (a failing one is reported with its output, a shell-syntax one is refused).
- **F6-3** is tested on fixture projects whose scripts are small node programs: pass, fail with the reason, timeout, refused plan checks, only the given environment, a wrapper, and nothing-ran-is-not-a-pass.

## Not verified

- Nothing here has run with a real model. Whether Claude Code's own tools (Read, Glob) behave inside the sandbox, and what `claude` needs mounted to start (its install directory, a model credential, a package cache), is still open: F6-4 gives the pieces and the tests use a stand-in. The first real run is the next thing to try, in a disposable environment with `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` set, and its result goes here.
- The loop edits files and the factory checks afterwards; it does not stop a write as it happens. What keeps a bad write out of the repository is the revert, the sandbox and the gates, not the builder behaving.
- The sandbox tests need bubblewrap and user namespaces. They ran where bubblewrap was installed (`apt-get install bubblewrap`); where it is missing or cannot start they are skipped with a note, so a CI runner that forbids user namespaces will not run them. Whether the GitHub-hosted runner does is not known.
- The gates need a project's dependencies installed in the worktree; `installDependencies` does that with scripts off, tested with a wrapper standing in for npm, not against a real registry.

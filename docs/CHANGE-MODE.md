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
| F6-2 | A scrubbed environment for the builder (the allowlist above), and the sandbox command that confines it | Next |
| F6-3 | A gate runner: in the worktree, run `check:all`, `boundaries:check`, `css:check`, `model:code-check` and the plan's `automated_checks`, each with a timeout, and report which failed and why | Next |
| F6-4 | A builder with tools, confined as above, in the T1 loop: write a failing test, make it pass, run the gates after each step, stop at the plan phase's boundary, with an iteration cap that stops early when the same failure repeats (from `docs/archive/phase2-spike.patch`) | Needs F6-2 and F6-3 |
| F6-5 | The pipeline's change mode: read-only research agents that return `file:line` references, a plan, the build in a worktree, a pushed branch and a pull request with the real diff | Needs F6-4 |
| F6-6 | The reviewer's input is the real diff, `model:code-check` runs on the worktree, and an end-to-end mock run | Needs F6-5 |

## Not verified

Nothing here has run with a real model. F6-1 is tested with real git repositories (a patch that applies, one that does not, one that touches a protected path, a hook that would change the author). Whether a sandboxed builder can be confined as described is what F6-4 must show.

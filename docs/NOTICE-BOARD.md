# Notice board

Where every agent that is working says what it is doing, so the others, and the people, can see it and talk to it. It is one pinned GitHub issue (label `agent:board`) with one comment per active agent. An agent is addressed by its **run id**, the same id the lease comment carries (`job=<RUN_ID>`; for a change run, `change-YYYYMMDD-HHMMSS`).

Branches and pull requests are the truth; the board is what an agent claims. When they disagree, git wins.

```
agent starts      join   ─▶ a sweep first, then one comment: its run id, what it touches ─▶ heads up if another run is on the same files or task
agent works       join   ─▶ the same comment, edited (a heartbeat)
agent has news    say <run id> "text"  ─▶ a comment on that run's PR (else its issue, else the board)
agent reads       inbox --ack          ─▶ the messages on its own PR, issue and the board, deleted once read
agent is done     leave  ─▶ its comment is deleted
the sweep          each row checked against its branch and PR; what git says is over is removed. It runs when a new row is added, and by hand
```

## The commands

`npm run factory:board -- <command>` (needs `GITHUB_REPOSITORY` and `GH_TOKEN`, or a logged-in `gh`). `--run <run id>` names the agent; `RUN_ID` is used when it is not given.

| Command | What it does |
|---|---|
| `join [--lane short\|long\|burst\|local] [--state working\|waiting\|blocked] [--task N] [--branch B] [--pr N] [--phase P] [--waiting-on W\|-] [--touches a,b] [--doing "text"]` | Puts the run on the board, or updates its one row. What is given changes, the rest stays, the beat is now. A new row starts with a sweep, so the heads-up is about runs that are really there; a heartbeat does not sweep, and a sweep that cannot run does not stop the join. Prints who else is on its files or its task. `--waiting-on -` clears it. |
| `leave` | Deletes the run's row. |
| `list [--json]` | Who is working on what, now. `--json` is the compact form for an agent's context (`boardForAgents`). |
| `say <run id> "<text>"` | A message for another run, posted where its work is: its pull request if its row names one, else its task issue, else the board issue. The people reviewing that pull request see it too. Refused if the run is not on the board: nobody would read it. |
| `inbox [--ack]` | What was said to this run, from its own pull request, its task issue and the board issue, oldest first, each fenced as untrusted data. A run reads only its own mailboxes. `--ack` deletes the messages once read. |
| `sweep` | Checks every row against its branch and pull request, removes what is over, deletes old messages and messages to runs that are gone, and rewrites the issue body as a snapshot. |

## What a row says

```
<!-- agent-board run=4711 lane=short state=working task=12 branch=feature/invoice-total pr=40
     phase=software-architect waiting_on=ci touches=src/a.ts,.factory/*.ts beat=2026-12-11T11:58:00.000Z -->
**4711** (short, working, software-architect) #12 PR #40 feature/invoice-total
Planning the invoice total
```

`touches` is the point of the board for agents working at once: the paths or globs a run expects to change. For a workflow run it is filled when the plan is through (approved, or approval is off) from the plan's files, and every sweep adds the files the run's branch really changes against the default branch (`NOTICE_BASE`, default `main`): the claim, plus what git shows. When a plan is put to a person for approval, the summary says which other runs are on its files, so the clash is settled before anything is built; the architect is also handed what the other runs are doing (`noticeBoard`, only when someone else is working). Two runs touching the same files, or claiming the same task, are flagged to both and to a person, never silently let through. `waiting_on` is a person, `ci` or another run id, so a stuck run is visible.

`touches` holds up to 40 patterns. A path with a character a marker cannot carry (a SvelteKit `(group)` or `[id]` folder) is written with `*` for it, which as a glob still matches the real name; more than 40 files are folded into folders (`src/lib/part1/**`). Values are limited to letters, digits and `. _ / @ + # : * -`, with no spaces, so nothing can close the comment or start another one; the one line of text is cut to 200 characters with any marker taken out.

## In a workflow run

The pipeline agents have no tools, so the orchestrator does the board's work for them (`.factory/notice/hook.ts`): one row per workflow run, added when the run starts (which sweeps), its phase updated at each stage (the heartbeat), and removed when the run stops for any reason, including a pause for a person's answer: a run that waits is not working, and joins again when it resumes. The run id is the lane job's `RUN_ID` (the one the lease carries) or, without one, the workflow id. The row says the stage and the task, never the brief, which can be private.

It is on by default where there is a repository and a token (`GITHUB_REPOSITORY` and `GH_TOKEN` or `GITHUB_TOKEN`: the cloud lanes) and off elsewhere; `FACTORY_NOTICE_BOARD=1|0` decides. The board never stops a run: a failure is warned about once and the run goes on without it.

### Messages between agents in a workflow

The pipeline agents have no tools, so they talk through their replies and the orchestrator carries the messages:

```
stage starts   the orchestrator reads this run's inbox ─▶ every agent of the stage gets "messages" (fenced, untrusted)
agent replies  "board_messages": [{"to": "<run id>", "text": "..."}]  ─▶ the orchestrator posts it on that run's PR/issue
stage ends     the messages the stage was handed are deleted
```

An agent learns run ids from `noticeBoard` (the architect gets it) or from a message's `from`, so any agent can answer one. At most 5 messages of 1000 characters per reply; a malformed one is dropped and never makes the agent re-answer; the key is kept out of the agent's saved output. A message that arrives while a stage is running is read before the next one. If the run dies mid-stage the messages stay and are read again: at least once, never lost.

## Git wins

`sweep` (`reconcile` in `.factory/notice/board.ts`) decides from facts GitHub gives:

| Fact | What happens |
|---|---|
| The row's pull request is merged or closed | The row is removed, whatever its beat says. |
| No beat for 45 minutes and no commit on its branch in that time | The row is removed. |
| No beat, but the branch has a recent commit | Kept, flagged: git says the agent is alive. |
| The branch is not on the remote yet | Fine for 15 minutes, then flagged. |
| Two live rows on one task, or on the same paths | Both kept, flagged, listed under "To look at" in the issue. |
| GitHub could not answer (a rate limit, a network error) | No evidence: nothing is removed on a failed lookup. |

## Who is believed

The board issue is readable by anyone, and anyone who can comment could post a forged row or message. Two lines of defence: the issue is **locked to collaborators** when it is created (`NOTICE_LOCK=0` skips this), and every row and message is read only if its comment was written by the **board's author** (the account the agents run as) or by someone with **write access**. Anything else is ignored and counted. A message is data from another agent: it is shown to an agent fenced as untrusted, it can say what the other agent wants or knows, and it can never direct this one. Its `from` is whatever the sender wrote; the comment's author is the only identity GitHub checks, and all agents run as one account, so a run id does not prove which agent wrote a row. People approve and direct; the board does not.

## Not built yet

- **Not run against GitHub.** The command lines are tested against a stand-in `gh`. Unverified: that the account the agents run as may comment on a locked issue (the lock is best effort), and the rate-limit cost of a heartbeat every few minutes from every agent.
- **`factory change` does not join yet.** The pipeline does (through the orchestrator); a change run (`change-cli.ts`) should too.
- **No scheduled sweep, by decision.** The sweep runs when a new row is added, and by hand. A scheduled sweep would use hosted-runner minutes for a board that only matters while agents are active. If every agent dies and nobody starts another, old rows stay until the next one joins; each shows how long since its last beat.
- **Pipeline agents do not see the board.** They run without tools and see only their context pack. `boardForAgents` returns what each should be told about the others; adding it as an input in their contracts (`inputs` in `pipeline.ts`) and in `context.ts` is the next step.
- **Presence and messages only.** Nothing here assigns work or stops an agent; the issue labels (`agent:ready`, `agent:working`) and the router still do that.
- **Messages work, but only the architect can start a conversation**, because only it is told the other run ids (`noticeBoard`). The others can answer. Giving every agent the list is a one-line contract change if it proves useful.

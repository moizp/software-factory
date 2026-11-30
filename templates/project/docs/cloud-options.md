# Cloud options for running agents

What this project uses to run agents in the cloud, and why. Provider limits and prices change, so this page is reviewed every three months and whenever a lane hits a limit (see `docs/CLOUD-RUNNERS.md`, section 8 in the factory). Copy it to `docs/cloud-options.md` and keep `cloud_options_reviewed` in `project.config.json` in step with the date below.

Last reviewed: YYYY-MM-DD by NAME

## Options

One row per option in use or considered. Numbers come from the provider's own page, read on the date shown; write "not stated" rather than a guess.

| Option | Role (short jobs, long jobs, overflow, code execution) | Source page and date read | Free allowance and price | Limits (concurrent, CPU and memory, longest run, idle rule) | At the limit | Decision |
|---|---|---|---|---|---|---|
| GitHub Actions | | | | | | |
| Oracle Cloud VM | | | | | | |
| Buddy.works | | | | | | |
| Railway sandboxes | | | | | | |

## Since the last review

- Usage (`npm run report:usage`, the sweep's report): 
- Lanes that failed or ran out, and why: 
- Prices, limits or terms that changed: 
- Options found that were not on the list: 

## Credentials and reach

| Lane | Credential and its scope | Last rotated | Network reach |
|---|---|---|---|
| | | | |

## Decisions

- YYYY-MM-DD: what was decided, by whom, and what would change it.

## Could not verify

- 

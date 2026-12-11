# Public beta decision

Apex's first public demo should answer one question: can someone hand over a
small task, see exactly which requirement failed, and decide whether the
revision is good enough? Use the [first task guide](FIRST_TASK.md) as the
entry point.

## Run a five-person pilot

Recruit five Windows users who have never used Apex, including at least two
who have never configured an API client. Give each the same download link,
the example task and a small agreed API budget. Let them choose when to open
the guide. Record help requests and the step where they occurred.

| Measure | How to record it | Proposed release target |
|---|---|---|
| Install | Time from opening the download to the dashboard, plus download size and any restart | Publish the median and range across all five attempts, including failures |
| Offline review | With the practice page, find the failed check, fix it, and identify what changed | At least four of five complete it unaided |
| Real handoff | From a running dashboard, configure the model if needed, hand off a task and open its reviewed output | At least four of five within 15 minutes without maintainer help |
| Understanding | Ask which file was checked, which attempt they would accept and whether another retry uses credits | At least four of five answer all three correctly |
| Recovery | On a disposable profile, interrupt a task or decline a retry, then reopen Work | Record the task state, any new provider calls and whether the prior artifact remains readable |

Record operating system, build, elapsed time, outcome and the first blocker.
Count a setup failure in the denominator. Use a test profile and share only
redacted results. Publish pilot results alongside the build they exercised.

## What to build from the results

| If people struggle with… | Next product change | Evidence it helped |
|---|---|---|
| Finding or running the right Windows launcher | A versioned Windows release asset with one visible entry point and a published checksum | A new user can locate, download and start the same release from GitHub |
| Knowing whether credits are connected | A provider connection test in Settings showing the selected model, result, and a useful recovery action | A user can distinguish a missing key, an unavailable model and a quota problem |
| Creating checks before the first live task | Create a starter task and its file checks directly from Work | A first-time user can hand it off without a separate chat turn |
| Judging the revision | A line-level before/after view of the two pinned output files beside the check results | A reviewer can identify a meaningful content change even when all checks stay green |

## Compare the same jobs across products

Run each job three times per product from a clean profile. Use the same input,
model and budget where supported. Record the actual configuration and mark
an unsupported setup separately. Capture completion, elapsed time, user
interventions, billed cost when available, and the produced artifact. Have a
second person score artifact quality without seeing the product name.

| Comparison | Job to run | What to inspect |
|---|---|---|
| Apex and Hermes Agent | Provide a project preference, start a new session, then request an update using it | Recall accuracy and whether the preference is applied correctly. [Hermes Agent](https://github.com/NousResearch/hermes-agent) |
| Apex and OpenClaw | Submit a note from a phone, resume on desktop, then disconnect and reconnect | Lost or duplicate notes and time to recover. [OpenClaw](https://github.com/openclaw/openclaw) |
| Apex and OpenHands | Fix a failing test in the same small repository, then review the change | Clean test run, unrelated edits, cost and human interventions. [OpenHands](https://github.com/OpenHands/OpenHands) |
| All four | Draft release notes with a named output file and required heading, then request one revision | Final file quality, evidence of checks and whether the reviewer can recover the previous draft |

These are proposed tests. Publish a leaderboard only after running them. For
the public demo, record an actual release build and show the first draft,
failed criterion, revised file, cost and final review in one sequence.

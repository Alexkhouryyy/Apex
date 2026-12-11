![Apex](docs/assets/apex-banner.png)

# Apex

[![Tests](https://github.com/Alexkhouryyy/Apex/actions/workflows/tests.yml/badge.svg)](https://github.com/Alexkhouryyy/Apex/actions/workflows/tests.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-blue)

**A self-hosted, voice-first, always-on personal AI agent.** Runs on your own
hardware. Model-agnostic — Claude, GPT, Gemini, or a local Ollama model, no
lock-in. One persistent "brain" that every device and channel is a window
into, not a chat log that forgets you between sessions.

## Quickstart

**First time here?** On Windows, open `Apex.bat` in the project folder to set
up a model and start the app. To try a review before installing anything,
open `dashboard/static/first-task.html` from the downloaded project. It runs
offline and uses no credits. [First task guide](docs/FIRST_TASK.md)

```bash
pip install -r requirements.txt
cp .env.example .env          # then fill in your keys
python main.py --text         # text mode (no mic/speakers needed)
```

`python main.py` alone runs full voice mode. The web dashboard starts
automatically — watch the console for `[Dashboard] http://127.0.0.1:7860`.

For a health check, run `python -m tools.doctor`. On Windows,
`Test-Apex-Hardware.cmd` measures camera, microphone, speaker and GPU behavior
and saves a dated report. [Hardware diagnostics](docs/HARDWARE_CHECK.md)

Run the Python suite with `python scripts/run_tests.py`. It creates a fresh
database and vault for each run. You can also pass a single test file, for
example `python scripts/run_tests.py tests/test_smoke.py` to boot Apex against
a local scripted model. [Testing guide](docs/TESTING.md)

## Project guides

| What you want to do | Where to start |
|---|---|
| Help test the public beta and compare Apex with other agents | [Pilot tasks, release targets and comparison protocol](docs/PUBLIC_BETA.md) |
| Tour Apex and see which features have been verified | [Guided tour](docs/USE_ALL_OF_APEX.md) · [Overview](docs/APEX_OVERVIEW.md) · [Capability matrix](docs/CAPABILITY_MATRIX.md) |
| Edit and run a project from `/code` | [Code workspace](docs/CODE.md) · [Full IDE setup](ide/README.md) · [Windows acceptance checks](docs/CODE-WINDOWS-ACCEPTANCE.md) |
| Organize work, read documents or compare models on tasks | [Work and projects](docs/WORK.md) · [Document sources](docs/DOCUMENTS.md) · [Task evaluations](docs/TASKS.md) |
| Use voice, screen sharing and avatars | [Celine voice mode](docs/CELINE.md) · [Full-body avatar](docs/AVATAR.md) · [Local GPU video avatar](docs/VIDEO_AVATAR.md) · [Streamed Simli avatar](docs/LIVE_AVATAR.md) |
| Create and inspect objects on the board | [Board gestures](docs/BOARD_MOVES.md) · [Design workbench and exports](docs/DESIGN_WORKBENCH.md) · [Manufacturability checks](docs/FORGE.md) |
| Use Apex from a phone or verify a device setup | [Deploy a relay](docs/RELAY_DEPLOY.md) · [Hands-on checks](docs/PROVE_IT.md) · [Ordered device checklist](docs/CHECKLIST.md) |
| Explore the research integrations | [Read-only software analysis](docs/REVERSE.md) · [Hypothesis testing](docs/GENESIS.md) · [Incident replay](docs/research/chronicle-integration.md) · [Council evaluation](docs/research/council-readout-integration.md) · [Memory selection](docs/research/engram-integration.md) |
| Follow the roadmap and reproduce its acceptance checks | [End-to-end demo](docs/DEMO.md) · [Blueprint status](docs/APEX_BLUEPRINT_STATUS.md) · [Open-source register](docs/OPEN_SOURCE_REGISTER.md) · [v2 roadmap](docs/APEX_V2_PLAN.md) |

## What it does

- **Talks, sees, and acts** — voice or text, reads your screen, controls your
  computer (clicks, keystrokes, browser automation), runs shell commands and a
  persistent Python REPL, behind a dangerous-command safety gate.
- **Remembers everything, in one place** — a single SQLite brain (memory,
  goals, skills, telemetry) that every device is a window into, with semantic
  search and a knowledge graph over your own files.
- **Acts on its own, with a governor** — a background loop reads goals and
  context on a timer and proposes the next action; safe steps run
  automatically, risky ones stage for your approval first. Nothing on your
  computer happens without that gate.
- **Reaches you everywhere** — Telegram, Discord, Slack, WhatsApp, Signal, and
  phone/SMS via Twilio, plus an installable PWA dashboard with web push, all
  driven by the same brain.
- **A multi-model council** — Claude, GPT and Gemini debate a question to a
  synthesized answer; a blind side-by-side comparison mode tracks which model
  actually wins your preference over time.
- **Sees your hands** — a native webcam hand tracker (no browser, no
  third-party service) drives a 3D glass board on the dashboard: pinch to
  drag, two hands to scale and rotate cards and real 3D models.
- **Builds what you ask for** — "Apex, create a red cube, 50 millimetres
  wide" creates a real, measured object in Blender and puts it on the board,
  through a restricted command set with no arbitrary code execution.
- **Operable from itself** — a Control tab edits settings, shows MCP server
  health, switches themes, checks for and pulls updates, and restarts Apex —
  no terminal needed after first setup.
- **Runs on your subscription** — the conversation can route through your
  existing Claude subscription instead of metered API credits, with an
  automatic fallback and honest cost reporting.
- **Self-improving** — writes its own tools on a capability gap, consolidates
  what worked in a nightly reflection pass, and rolls back changes that
  measurably hurt approval rates.

## Setup options

### Screen companion

Open **Screen companion** in the dashboard sidebar (or `/companion`). Share a
window, talk or type, and use **Float** to keep Apex above your work in a browser
that supports Document Picture-in-Picture. **Bubble ⊙** then shrinks the floating
window to a small always-on-top orb — just Celine, her last reply and the mic;
click the orb to open it back out. **Discuss** investigates and gives
advice; **Work** enables Apex's existing action tools for your requested task.
Tool results appear beside the reply, and **Stop** interrupts further steps.

This first version sends screen snapshots with messages, uses tap-to-record
voice, and offers optional minute-by-minute check-ins. It does not provide
continuous video reasoning or hands-free, full-duplex voice. See
[docs/SCREEN_COMPANION.md](docs/SCREEN_COMPANION.md) for setup, costs, limitations,
and the live acceptance checklist.

### Keys

Set `ANTHROPIC_API_KEY` for the default Claude model. Other hosted models use
their provider’s key. A local Ollama model uses your running Ollama server.
Store your keys in the gitignored `.env` file.

### Switching models

- At launch: `python main.py --text --model gpt-4o`
- At runtime: type `/model gemini-2.5-flash` (or `/model` to list options)
- Council debate: type `/council <your question>`

### Optional features

Off by default — each needs one `.env` flag and, for the hardware-facing
ones, something running alongside Apex:

| Feature | Flag | Needs |
|---|---|---|
| Hand tracking + 3D glass board | `HANDTRACK_ENABLED=true`, `BOARD_ENABLED=true` | A webcam. Open `/board` on the dashboard. |
| Voice-driven 3D creation | `BLENDER_ENABLED=true` | Blender running with `blender/apex_blender_addon.py` installed — see [blender/README.md](blender/README.md). |
| Run on your Claude subscription | `SUBSCRIPTION_ENABLED=true` | The `claude` CLI installed and logged in. |
| MCP tool servers | — | `mcpServers` in `mcp_servers.json`, `.mcp.json` or `~/.claude/settings.json`. Either a local process (`command`) or a remote endpoint (`url` + `headers`). Secrets go in `.env` as `${VAR}` — these files are in git. Status on the dashboard's **Control** tab. |

## Remote Access (Tailscale)

Use the dashboard from your phone anywhere — no shared Wi-Fi required.
[Tailscale](https://tailscale.com) is a private WireGuard mesh that links only
your own devices; it is safer than exposing the dashboard to the public
internet.

**1. Install Tailscale** on the host computer and on your phone, and sign both
into the **same account**.

**2. Get the host's Tailscale IP** — on the computer:
```bash
tailscale ip -4        # e.g. 100.x.y.z
```

**3. Configure Apex** — in `.env`:
```
DASHBOARD_HOST=0.0.0.0
DASHBOARD_TOKEN=pick-a-strong-password
```
`DASHBOARD_TOKEN` is your backstop password — always set it when binding to
`0.0.0.0`. Start Apex.

**4. Open it on your phone's browser:**
```
http://100.x.y.z:7860
```

**Nicer — HTTPS with a name instead of an IP.** On the host run:
```bash
tailscale serve 7860
```
Then open `https://<machine-name>.<your-tailnet>.ts.net` (MagicDNS, on by
default). No port, no IP, proper TLS.

> The host computer must stay on and running Apex. Tailscale connects your
> devices — it does not keep Apex alive.

## Security

API keys never belong in the repo. They live only in `.env`, which is
gitignored. `.env.example` (placeholders only) is the template.

Dashboard approvals for pending actions, forged tools, executable skills,
skill instructions, outbound email, and bulk writes, plus self-modifications,
require the master `DASHBOARD_TOKEN`. Configure it and sign in before using
those controls. Individual data writes (memories, notes and goal proposals)
can still be approved by paired devices without owner-approved provenance.
Browser mutations must come from the dashboard's own origin. Authenticated
browser extensions and individually authenticated inbound webhooks remain supported.

`SAFETY_REVIEW_REQUIRED` defaults to `true`: if semantic review fails or is
disabled, affected tool calls require explicit confirmation. Background tasks
without a confirming user are refused. Setting it to `false` explicitly permits
the weaker pattern-only fallback. Existing `.env` files keep their configured value.

The persistent Python REPL runs on the host and requires
`EXECUTION_BACKEND=local` with `SANDBOX_REQUIRE=false`. Under Docker or required
isolation it refuses to start or execute, including reuse of an existing kernel.
Use sandboxed `bash` for isolated Python instead.

Model completions and streams share daily/session budget enforcement and usage
recording. Parallel calls reserve a conservative request estimate before
dispatch; reported usage replaces that reservation atomically. Failed or
cancelled calls without final usage record a marked estimate instead of a free
call. A ledger failure or process crash keeps its reservation held. These are
token-price estimates, not a provider invoice or a hard billing guarantee.
Large prompts and media can therefore require more remaining allowance.

Unpriced remote models require `MODEL_PRICING_JSON` when caps are enabled;
cost remains unknown if caps are explicitly disabled. Ollama calls remain free.
The dashboard shows reserved allowance, estimated calls and unknown costs.
Changing caps requires the master token. Text-completion streaming falls back to a blocking
call only when unsupported before dispatch; a failed stream is not retried
automatically. Historical rows are retained without retroactively repricing them.

Native desktop control uses `xdotool` on Linux X11 and PyAutoGUI on Windows
and macOS. Linux Wayland and hosts without an active desktop report control as
unavailable. Failed or timed-out input commands propagate errors, and screen
size detection never substitutes an invented resolution. Windows typing uses
Unicode keyboard input without replacing the clipboard; macOS native typing
supports ASCII and rejects unsupported characters before typing. Successful
responses mean input was sent; inspect a fresh screenshot to verify the app's
result. PyAutoGUI's fail-safe remains available.

### Pre-commit secret guard

A version-controlled hook blocks commits that contain a key or an env file.
Activate it once per clone:

```bash
git config core.hooksPath .githooks
```

It rejects staged `.env` / `*.key` / `*.pem` files and scans added lines for
live key patterns. Bypass a verified false positive with
`git commit --no-verify`. For a heavier industry-standard scanner, install
[`gitleaks`](https://github.com/gitleaks/gitleaks) and run
`gitleaks protect --staged`.

### Before making this repo public

1. Scan all history: `gitleaks detect` (or `trufflehog git file://.`) — expect 0 leaks.
2. Confirm no tracked secrets: `git ls-files | grep -E '\.env$|\.db$'` should be empty.
3. Enable GitHub **Secret Scanning + Push Protection** (Settings → Code security) — free on public repos.
4. **Rotate every API key** and update `.env`. Rotation is the only true fix for any key that was ever pasted, screenshotted, or shared.
5. Verify `.env.example` still holds only placeholders.

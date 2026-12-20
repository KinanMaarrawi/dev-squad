# `dev-squad`

**Zero-dependency multi-agent `tmux` cockpit, Unix-socket broker, MCP blackboard, live Git Collision Radar, and localhost Web Flight Deck for Claude Code (`claude`) and Antigravity (`agy`).**

`dev-squad` launches real native coding-agent TUIs side-by-side on any repository with a raw-mode ANSI **Squad Cockpit** at the bottom and a live **Flight Deck Web Mission Control** in your browser—while writing **zero tracking or config files** into your target repository.

```text
╭──────────────────────────────┬──────────────────────────────╮
│ [CLAUDE] Claude              │ [AGY] Gemini                 │
│ Core, Backend & Domain Logic │ Surface, Tooling & Verify    │
│                              │                              │
│  (real native claude TUI —   │  (real native agy TUI —      │
│   click in anytime for tool  │   embedded --no-server with  │
│   approvals or /commands)    │   MCP tools & Stop hooks)    │
├──────────────────────────────┴──────────────────────────────┤
│ ◆ DEV-SQUAD my-repo:main │ CLAUDE+AGY │ HOPS ●●○○ 2/4 [AUTO]│
│ Claude ● IDLE (2 claims) │ Gemini ◉ BUSY (3 claims) │ ✓ CLEAN│
│ ─────────────────────────┼──────────────────────────────────│
│ 21:14 CLAUDE→GEMINI      │ GIT COLLISION RADAR              │
│   [handoff] Auth schema  │ ▪ Claude: src/auth, src/db       │
│   ↳ files: src/auth.ts   │ ▪ Gemini: src/ui, tests/e2e.ts   │
│ 21:15 ★ SYSTEM           │ ──────────────────────────────── │
│   Playbook /split active │ SQUAD BLACKBOARD (2)             │
│                          │ ◈ [contract] Session Token API   │
│ [@BOTH ▸] /duel Redis vs Postgres session store_            │
╰─────────────────────────────────────────────────────────────╯
```

---

## Why `dev-squad`?

Running two coding agents in separate terminals usually turns **you** into a human clipboard—copying API contracts, refereeing merge collisions, and burning tokens when one agent hits a provider rate limit.

`dev-squad` connects both agents through a per-session **Unix-socket Broker**, **6 MCP tools**, and **fail-open Lifecycle Hooks**:
1. **Direct Agent-to-Agent Relay (No Copy-Paste):** Agents message each other directly with `peer_send` and `peer_inbox`. Idle peers are woken automatically via `tmux` bracketed paste; busy peers receive incoming messages atomically on turn completion via `Stop` hooks—capped by a configurable hop limit (default `4` hops) so agents can never spiral into an infinite loop.
2. **Zero Target-Repo Pollution:** No `PLAN.md`, `HANDOFF.md`, `.mcp.json`, or `.claude/` files are ever written into the repo you are working on. Shared contracts, tasks, and review findings live on the in-session **Squad Blackboard** (`squad_board`).
3. **Live Git Collision Radar:** Cross-checks each agent's declared file ownership (`claim_scope`) against live `git status --porcelain` edits—flagging overlapping scope claims and unclaimed dirty files in real time before merge conflicts happen.
4. **Built for Real Quota Limits:** Seamlessly switch between `claude + agy`, **Twin-AGY (`agy + agy`)** when conserving Claude quota, **Quota-Shield (`/conserve`)** to keep Claude asleep during chatter, **Pass the Baton (`/baton`)** to rescue an in-flight task when an agent hits a rate limit, or **`dev-squad demo`** to test everything offline with zero tokens.
5. **Zero External Runtime Dependencies:** Built strictly on Node.js 22 `node:*` built-in standard library modules. Only `typescript` and `@types/node` exist as `devDependencies`.

---

## Architecture

```mermaid
flowchart TB
    subgraph TMUX["tmux 3-Pane Workspace (dev-squad-<repo>-<id>)"]
        direction LR
        LEFT["Top-Left Pane (claude slot)<br/>Claude Code OR AGY-Core OR Sim-Core"]
        RIGHT["Top-Right Pane (gemini slot)<br/>Antigravity (agy --no-server) OR Sim-Surface"]
        COCKPIT["Bottom Full-Width Pane: Raw-Mode ANSI Squad Cockpit<br/>(@both / @claude / @gemini · /split · /duel · /review · /baton · /conserve)"]
    end

    subgraph BROKER["Per-Session Local Broker (Unix Socket HTTP + SSE)"]
        STORE["Atomic session.json + messages.jsonl<br/>(~/.local/state/dev-squad/sessions/<id>/)"]
        RADAR["Git Territory & Collision Radar<br/>(claim_scope vs git status --porcelain)"]
        RELAY["Hop-Capped + Quota-Shield Relay Engine"]
    end

    WEB["Flight Deck Web Mission Control<br/>(http://127.0.0.1:<port> live SSE)"]

    LEFT <-->|"MCP stdio + Fail-Open Hooks"| BROKER
    RIGHT <-->|"MCP stdio + Fail-Open Hooks"| BROKER
    COCKPIT <-->|"Unix Socket HTTP + SSE"| BROKER
    WEB <-->|"Localhost HTTP + SSE"| BROKER
    RELAY -->|"Idle wakeup: tmux paste-buffer"| LEFT
    RELAY -->|"Idle wakeup: tmux paste-buffer"| RIGHT
```

---

## Requirements & Installation

- **OS:** Linux or macOS
- **Node.js `>= 22.0.0`** (e.g., `brew install node`, `dnf install nodejs`, `fnm install 22`, or `nvm install 22`)
- **`tmux`** (`brew install tmux`, `sudo apt install tmux`, or `sudo dnf install tmux`)
- **Antigravity CLI (`agy`)** and/or **Claude Code CLI (`claude`)** *(neither is required to run `dev-squad demo`)*

Make sure `~/.local/bin` is on your `PATH` (add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc` or `~/.bashrc` if needed).

### Option 1: One-Line Prebuilt Release Install (Recommended for Any Machine)

Downloads the prebuilt zero-dependency GitHub Release archive (~35 KB), verifies its SHA-256 checksum, extracts to `~/.local/share/dev-squad`, installs `~/.local/bin/dev-squad`, and registers the Antigravity plugin—**no `git` or `npm install` required**:

```bash
curl -fsSL https://raw.githubusercontent.com/KinanMaarrawi/dev-squad/main/scripts/install.sh | sh

# Verify everything is ready:
dev-squad doctor
```

To pin a specific release version:
```bash
curl -fsSL https://raw.githubusercontent.com/KinanMaarrawi/dev-squad/main/scripts/install.sh | DEV_SQUAD_VERSION=v0.1.0 sh
```

### Option 2: Download Release Tarball Manually (or Airgapped / Offline Install)

Download `dev-squad.tar.gz` (and optional `dev-squad.tar.gz.sha256`) from [**GitHub Releases**](https://github.com/KinanMaarrawi/dev-squad/releases), copy it to the target machine, and run:

```bash
# Either install via the bundled installer script:
tar -xzf dev-squad.tar.gz
DEV_SQUAD_TARBALL=./dev-squad.tar.gz sh ./dev-squad/scripts/install.sh

# Or extract directly anywhere you keep tools and run install.mjs:
mkdir -p ~/.local/share && tar -xzf dev-squad.tar.gz -C ~/.local/share
node ~/.local/share/dev-squad/scripts/install.mjs
```

### Option 3: Install from Source (Contributors & Local Hacking)

```bash
git clone https://github.com/KinanMaarrawi/dev-squad.git ~/.local/share/dev-squad
cd ~/.local/share/dev-squad
npm install
npm run install:global
dev-squad doctor
```

### Updating & Uninstalling

- **Update:** Re-run the 1-line `curl ... | sh` command above (or `git pull && npm run install:global` if installed from source).
- **Uninstall:**
  ```bash
  dev-squad uninstall           # Removes ~/.local/bin/dev-squad and Antigravity plugin cleanly
  dev-squad uninstall --purge   # Also removes ~/.local/share/dev-squad and saved session state
  ```

### What the Installer Configures

1. Writes `~/.local/bin/dev-squad` pinned to a verified Node 22+ binary on that machine (`/usr/bin/node`, `/opt/homebrew/bin/node`, `/usr/local/bin/node`, or active `nvm`/`fnm`/`mise` binary) so target-repo `.nvmrc` or `.venv` activations never break `dev-squad`.
2. Installs `~/.gemini/config/plugins/dev-squad/` (`plugin.json`, `mcp_config.json`, `hooks.json`) and merges `"dev-squad": { "enabled": true }` non-destructively into `~/.gemini/config/config.json`. Outside an active `dev-squad` session, all hooks and MCP calls fail open in `<2ms` as clean no-ops.

---

## Choosing a Squad Lineup

Run `dev-squad` inside **any project directory**:

### 1. Classic Dual-Species Squad (`claude + agy`)
```bash
dev-squad
# Or start with Quota-Shield already active:
dev-squad --conserve
```
- **Top-Left (`claude`):** Native `claude` TUI configured ephemerally via `--mcp-config`, `--settings`, and `--append-system-prompt-file` stored in `~/.local/state/dev-squad/sessions/<id>/`. Owns *Core, Backend & Domain Logic* by default.
- **Top-Right (`gemini`):** Native `agy --no-server` TUI with session-injected system instructions. Owns *Surface, Tooling & Verification* by default.

### 2. Twin-AGY Mode (`agy + agy` — Zero Claude Tokens)
```bash
dev-squad twin
```
- Launches **two independent `agy --no-server` embedded instances** side-by-side:
  - **Top-Left (`AGY-Core` / `ALPHA`):** Injected with the *Core, Architecture & Domain Logic* persona (`DEV_SQUAD_AGENT=claude`).
  - **Top-Right (`AGY-Surface` / `OMEGA`):** Injected with the *Surface, Verification & Adversarial Review* persona (`DEV_SQUAD_AGENT=gemini`).
- Full peer relay, Blackboard, Git Collision Radar, and Playbooks work identically without spending a single Claude token.

### 3. Zero-Token Interactive Simulator (`sim + sim`)
```bash
dev-squad demo
```
- Launches two interactive ANSI simulated agents (**Sim-Core** and **Sim-Surface**) wired into the **real** Unix-socket Broker, **real** Squad Blackboard, **real** Git Collision Radar, and **real** Web Flight Deck.
- Try `/split`, `/duel`, `/review`, `/baton`, `/conserve`, and the browser dashboard immediately for free.

---

## Multi-Agent Playbooks

Run playbooks from either the bottom **Squad Cockpit** or the **Web Flight Deck** toolbar:

### `/split <feature goal>` — Parallel Core + Surface Build
1. Resets the relay hop counter to `0` and posts a shared task on the **Squad Blackboard**.
2. Dispatches tailored role prompts to both panes simultaneously:
   - **Core (`@claude`)** inspects the repo, calls `claim_scope` on backend/domain files, publishes shared TypeScript/API contracts via `squad_board(kind: "contract")`, notifies Surface via `peer_send(kind: "handoff")`, and builds the core implementation.
   - **Surface (`@gemini`)** claims UI/CLI/test files (avoiding Core's claimed paths), builds against Core's Blackboard contracts, and coordinates E2E verification via `peer_send`.

### `/duel <question or bug>` — 2-Round Adversarial Critique
1. Keeps both agents **strictly read-only** (no file edits).
2. **Round 1:** Both agents independently investigate the codebase through distinct analytical lenses (*Systems invariants & concurrency* vs. *Boundary contracts, UX & security edge cases*) and record their concrete theses with `file:line` evidence on `squad_board(kind: "finding")`.
3. **Round 2:** Each agent challenges its peer via `peer_send(kind: "review_request")`, triggering automatic cross-examination and consensus synthesis via auto-relay.

### `/review [@claude | @gemini | git-ref]` — Strict Read-Only Diff Audit
- Dispatches `AGENTS.md` Review Mode over `git status` and `git diff` (or `git diff <ref>`).
- Agents report **only** concrete issues ranked by `[bug]`, `[contract]`, `[security]`, or `[edge-case]` with exact `file:line` references (or `LGTM`), posting findings to `squad_board` and sending verdicts via `peer_send(kind: "review_result")`.
- When **Quota-Shield** is active, `/review` defaults to `@gemini` unless `@claude` is specified explicitly.

### `/baton [note or gemini->claude]` — Quota Rescue / Mid-Flight Takeover
Designed for the exact moment an agent hits a usage limit mid-feature:
1. Captures a live **Baton Packet** containing `git status --short`, `git diff --stat`, previously claimed scopes, open Blackboard contracts/tasks, and the latest peer conversation context.
2. Transfers all claimed file scopes from the retiring agent (default `claude`) to the surviving agent (`gemini`), posts the Baton Packet to the Blackboard, and automatically activates **Quota-Shield** so the exhausted agent isn't woken again.
3. Dispatches the surviving agent to inspect the Baton Packet and partial working-tree edits, finish both halves solo, and run full verification.

---

## Cockpit Controls & Keyboard Shortcuts

You can click directly into any of the 3 `tmux` panes with your mouse (to approve tool calls, scroll agent output, or drag pane dividers). Inside the bottom **Squad Cockpit**:

### Keyboard Shortcuts
| Key | Action |
| :--- | :--- |
| `Tab` | Cycle active prompt target: `[@BOTH ▸]` → `[@CLAUDE ▸]` → `[@GEMINI ▸]` |
| `Enter` | Dispatch prompt or execute `/command` |
| `Up` / `Down` | Navigate Cockpit input history |
| `PageUp` / `PageDown` | Scroll the live Peer & Operator Feed |
| `Ctrl+A` / `Ctrl+E` | Jump cursor to start / end of input |
| `Ctrl+W` / `Ctrl+U` | Delete previous word / clear entire input line |
| `Ctrl+C` | Clear input line (if non-empty), or cleanly shut down session (if empty) |

### Inline Routing & Slash Commands
| Input | Description |
| :--- | :--- |
| `@both <prompt>` | One-off dispatch to both panes (resets hop count to `0`) |
| `@claude <prompt>` | One-off dispatch to top-left slot (alias: `@alpha`; switches active target if `<prompt>` omitted) |
| `@gemini <prompt>` | One-off dispatch to top-right slot (aliases: `@agy`, `@omega`) |
| `/split <goal>` | Launch parallel Core + Surface split playbook |
| `/duel <topic>` | Launch 2-round read-only adversarial duel (alias: `/debate`) |
| `/review [arg]` | Launch strict read-only code review |
| `/baton [arg]` | Pass full ownership, file claims & git diff context to surviving agent (alias: `/handoff`) |
| `/conserve [on\|off]` | Toggle **Quota-Shield** for Claude (alias: `/shield`) |
| `/pause` | Pause automatic peer wakeup/continuation (messages still queue safely in inboxes) |
| `/resume` | Re-enable auto-relay and reset hop counter to `0` |
| `/hops <1-50\|reset>` | Change max auto-relay hop cap (default `4`) or reset current hop count |
| `/board Title :: Detail` | Add a user task/contract note directly to the Squad Blackboard |
| `/radar` | Force an immediate Git Collision Radar scan |
| `/web` | Display the active localhost Flight Deck Web Mission Control URL |
| `/focus <claude\|gemini>` | Move `tmux` focus to top-left or top-right native TUI pane |
| `/status` | Flash live agent states, claim counts, and hop gauge |
| `/help` | Show quick command summary |
| `/quit` | Cleanly shut down Broker, Web server, and `tmux` session (aliases: `/exit`, `/q`) |

---

## Flight Deck Web Mission Control

Every session starts a zero-dependency localhost web dashboard (`http://127.0.0.1:<port>`, printed on launch and visible in the Cockpit header bar or via `/web` and `dev-squad status`; disable anytime with `--no-web` or pin a port with `--web-port 4545`).

- **Auto-Relay Circuit Strip:** Live agent status badges (`IDLE`, `BUSY`, `INIT`), claimed scope chips, visual hop-segment meter (`0 / 4`), plus 1-click **Pause Relay**, **Reset Hops**, and **Quota Shield** toggles.
- **Git Territory & Collision Radar:** Live scan of `git status --porcelain` cross-referenced with agent claims—highlighting `OWNER: claude`, `OWNER: gemini`, `UNCLAIMED` dirty files, or red `CLAIM CONFLICT` alerts.
- **Shared Squad Blackboard:** Live stream of `[CONTRACT]`, `[TASK]`, `[FINDING]`, `[DECISION]`, and `[BATON]` items posted by either agent or operator.
- **Interactive Command & Playbook Dock:** Dispatch prompts to `@both`, `@claude`, or `@gemini`, or launch `/split`, `/duel`, `/review`, and `/baton` directly from your browser.

---

## MCP Tools Exposed to Both Agents

Inside an active session, both panes automatically gain 6 tools from the `dev-squad` MCP server:

| Tool | Purpose |
| :--- | :--- |
| `peer_send` | Send a structured `handoff`, `question`, `review_request`, `review_result`, or `status` message (with optional `filesChanged`) to the peer agent; auto-wakes idle peer or delivers on `Stop` if busy. |
| `peer_inbox` | Read incoming peer/playbook messages (`unreadOnly?: boolean`) and mark them read. |
| `peer_status` | Inspect both agents' live status, claimed file scopes, relay hop counter, open Blackboard items, and active claim conflicts. |
| `claim_scope` | Declare owned files or directory prefixes before editing (`["src/auth", "tests/auth.test.ts"]`) and immediately detect overlap conflicts against the peer. |
| `squad_board` | List or upsert shared `contract`, `task`, `finding`, `decision`, or `baton` items on the Squad Blackboard without writing markdown files into the repo. |
| `git_radar` | Scan live git working-tree changes against both agents' claimed scopes to spot undeclared edits or collisions early. |

---

## CLI Reference

```text
Usage:
  dev-squad [options]         Launch 3-pane squad in current repository (default: claude + agy)
  dev-squad twin [options]    Launch Twin-AGY squad (agy + agy — zero Claude tokens)
  dev-squad demo [options]    Launch interactive Zero-Token Simulator squad
  dev-squad status            Inspect active session status, claims, hops, radar & Web URL
  dev-squad attach            Re-attach to the active tmux squad session for this workspace
  dev-squad stop [--all]      Cleanly stop active dev-squad session(s)
  dev-squad install           Install ~/.local/bin/dev-squad and ~/.gemini/config/plugins/dev-squad
  dev-squad uninstall [--purge] Remove global CLI wrapper & plugin (--purge removes install/session dirs)
  dev-squad doctor            Verify Node 22, tmux, claude, agy, socket paths & plugin setup

Launch Options:
  --twin, --twin-agy          Run two independent Antigravity (agy --no-server) panes (Core + Surface)
  --demo                      Run interactive zero-token simulated agents connected to the real Broker
  --conserve, --shield        Start with Quota-Shield ON (Claude only wakes on /review or @claude)
  --hops <n>                  Set auto-relay hop cap (default: 4)
  --web-port <port>           Pin localhost port for Flight Deck Web Mission Control (default: ephemeral)
  --no-web                    Disable localhost Web Mission Control HTTP server
  --no-attach, --detach       Start tmux session & broker in background without attaching
  --tmux-socket <name>        Run inside an isolated tmux -L <name> server
  -h, --help                  Show help message
```

---

## Project Structure & Development

```text
dev-squad/
├── src/
│   ├── shared/       # Pinned protocol types, XDG/socket paths, Git Collision Radar, Playbooks
│   ├── broker/       # Atomic session/JSONL state store, hop+shield relay engine, Unix+Web server
│   ├── mcp/          # Dual-framing (NDJSON + Content-Length) stdio JSON-RPC 2.0 MCP server
│   ├── hooks/        # Fail-open (1500ms cap) Claude Code & Antigravity lifecycle hook handler
│   ├── tmux/         # 3-pane tmux layout controller & bracketed-paste prompt injector
│   ├── cockpit/      # Raw-mode ANSI TUI renderer, keyboard loop & slash-command router
│   ├── web/          # Self-contained zero-dep Flight Deck Web Mission Control UI
│   └── cli/          # CLI entry, session bootstrap, zero-token simulator, doctor & installer
├── scripts/
│   └── install.mjs   # Global CLI wrapper & Antigravity plugin installer
└── tests/
    ├── core.test.ts        # Unit tests: broker, SSE, relay, Quota-Shield, radar, MCP & hooks
    └── integration.test.ts # E2E tests: isolated tmux -L 3-pane session, Web UI, /baton & installer
```

```bash
npm run typecheck     # Strict TypeScript check (tsc --noEmit)
npm test              # Build + run unit & isolated tmux -L E2E integration suites
npm run release:pack  # Build release/dev-squad-v*.tar.gz + SHA-256 checksums
```

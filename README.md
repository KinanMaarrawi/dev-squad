# `dev-squad`

**Zero-dependency multi-agent `tmux` cockpit, Unix-socket broker, MCP blackboard, live Git Collision Radar, and localhost Web Flight Deck for Claude Code (`claude`) and Antigravity (`agy`).**

`dev-squad` launches real native coding-agent TUIs side-by-side on any repository with a raw-mode ANSI **Squad Cockpit** at the bottom and a live **Flight Deck Web Mission Control** in your browser—while writing **zero tracking or config files** into your target repository.

![dev-squad 3-pane tmux workspace: Claude Code and Antigravity side-by-side with the Squad Cockpit below, showing a live /split playbook, auto-relay hops, prompt queue, and the Git Collision Radar](assets/tmux-workspace.png)

<p align="center"><sub>A <code>claude + agy</code> workspace after <code>/split</code>: Core claims scope, posts a contract, and hands off to Surface via auto-relay while the Cockpit tracks relay hops (2/4), queued prompts, Git Collision Radar, and live command syntax highlighting.</sub></p>

![Flight Deck Web Mission Control showing agent status cards, the auto-relay hop circuit, the peer packet stream, pending prompt queue, Git Territory and Collision Radar, and the Shared Squad Blackboard](assets/web-flight-deck.png)

<p align="center"><sub>The same session in Flight Deck Web Mission Control, served privately on localhost over SSE with authenticated single-use sign-in links.</sub></p>

---

## Why `dev-squad`?

Running two coding agents in separate terminals usually turns **you** into a human clipboard—copying API contracts, refereeing merge collisions, and burning tokens when one agent hits a provider rate limit.

`dev-squad` connects both agents through a per-session **Unix-socket Broker**, **6 MCP tools**, and **fail-open Lifecycle Hooks**:
1. **Direct Agent-to-Agent Relay (No Copy-Paste):** Agents message each other directly with `peer_send` and `peer_inbox`. Idle peers are woken automatically via `tmux` bracketed paste; busy peers receive incoming messages atomically on turn completion via `Stop` hooks—capped by a configurable hop limit (default `4` hops) so agents can never spiral into an infinite loop.
2. **Zero Target-Repo Pollution:** No `PLAN.md`, `HANDOFF.md`, `.mcp.json`, or `.claude/` files are ever written into the repo you are working on. Shared contracts, tasks, and review findings live on the in-session **Squad Blackboard** (`squad_board`).
3. **Live Git Collision Radar:** Cross-checks each agent's declared file ownership (`claim_scope`) against live `git status --porcelain` edits—flagging overlapping scope claims and unclaimed dirty files in real time before merge conflicts happen.
4. **Built for Real Quota Limits:** Seamlessly switch between `claude + agy`, **Twin-AGY (`agy + agy`)**, **Quota-Shield (`/conserve`)** to keep Claude asleep during peer chatter, or **Pass the Baton (`/baton`)** to rescue an in-flight task when an agent hits a rate limit.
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
- **Antigravity CLI (`agy`)** and/or **Claude Code CLI (`claude`)**

Make sure `~/.local/bin` is on your `PATH` (add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc` or `~/.bashrc` if needed).

### Option 1: One-Line Prebuilt Release Install (Recommended for Any Machine)

Downloads the prebuilt zero-dependency GitHub Release archive (~100 KB), verifies its SHA-256 checksum, extracts to `~/.local/share/dev-squad`, installs `~/.local/bin/dev-squad`, and registers the Antigravity plugin—**no `git` or `npm install` required**:

```bash
curl -fsSL https://raw.githubusercontent.com/KinanMaarrawi/dev-squad/main/scripts/install.sh | sh

# Verify everything is ready:
dev-squad doctor
```

To pin a specific release version:
```bash
curl -fsSL https://raw.githubusercontent.com/KinanMaarrawi/dev-squad/main/scripts/install.sh | DEV_SQUAD_VERSION=v1.0.0 sh
```

*(Note: `install.sh` requires SHA-256 checksum verification by default using `sha256sum`, `shasum`, or `openssl`. On minimal containers lacking all three, set `DEV_SQUAD_SKIP_CHECKSUM=1` explicitly to opt out.)*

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

- **Update (Prebuilt Release Install):** Re-run the 1-line `curl ... | sh` command above.
- **Update (Source / Git Clone Install):** `install.sh` and `uninstall --purge` intentionally refuse to overwrite or delete any directory containing `.git` to protect local work. If you cloned into `~/.local/share/dev-squad` (Option 3), update via Git instead:
  ```bash
  git -C ~/.local/share/dev-squad pull && npm --prefix ~/.local/share/dev-squad run install:global
  ```
- **Uninstall:**
  ```bash
  dev-squad uninstall           # Removes ~/.local/bin/dev-squad and Antigravity plugin cleanly
  dev-squad uninstall --purge   # Also removes saved sessions/ and non-git ~/.local/share/dev-squad install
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

### 2. Twin-AGY Mode (`agy + agy`)
```bash
dev-squad twin
```
- Launches **two independent `agy --no-server` embedded instances** side-by-side:
  - **Top-Left (`AGY-Core` / `ALPHA`):** Injected with the *Core, Architecture & Domain Logic* persona (`DEV_SQUAD_AGENT=claude`).
  - **Top-Right (`AGY-Surface` / `OMEGA`):** Injected with the *Surface, Verification & Adversarial Review* persona (`DEV_SQUAD_AGENT=gemini`).
- Full peer relay, Blackboard, Git Collision Radar, and Playbooks work identically across both panes.

### 3. Interactive Simulator (`dev-squad demo`)
```bash
dev-squad demo
```
- Launches two local simulated agents wired into the real Unix-socket Broker, Squad Blackboard, Git Collision Radar, and Web Flight Deck for offline testing and development.

You can also pick any lineup explicitly with `dev-squad --lineup <name>` (`claude+agy`, `twin-agy`, or `demo`). Today `dev-squad` ships adapters for Claude Code (`claude`) and Antigravity (`agy`); see [CONTRIBUTING.md](CONTRIBUTING.md#add-an-agent-cli) if you want to wire in another MCP-capable agent CLI.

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
| `Tab` | Autocomplete leading `/command` prefix, or cycle target: `[@BOTH ▸]` → `[@CLAUDE ▸]` → `[@GEMINI ▸]` |
| `Enter` | Dispatch prompt or execute `/command` |
| `Ctrl+J` / `Alt+Enter` / `Shift+Enter` | Insert a line break in multi-line input (`Ctrl+J` and `Alt+Enter` work in every terminal; `Shift+Enter` works when your terminal forwards modified Enter to `tmux` — in `kitty`, add `map shift+enter send_text all \x1b[13;2u` to `kitty.conf`, which `dev-squad doctor` checks). Pasted text also keeps its line breaks |
| `Ctrl+Backspace` / `Alt+Backspace` | Delete previous word (also `Ctrl+W`; stops cleanly at spaces & path slashes) |
| `Ctrl+Delete` / `Alt+D` | Delete next word forward |
| `Ctrl+Left` / `Ctrl+Right` | Jump cursor backward / forward by word |
| `Up` / `Down` | Move between lines in multi-line input, then navigate Cockpit input history (or scroll open Reader) |
| `Home` / `End` | Jump to start / end of the current line (also `Ctrl+A` / `Ctrl+E`) |
| `PageUp` / `PageDown` | Scroll the live Peer & Operator Feed (or open Reader) |
| `Esc` / `q` | Close the full-pane `/msg` or `/board` Reader modal |
| `Ctrl+K` / `Ctrl+U` | Delete to end of line / clear entire input line |
| `Ctrl+C` | Clear input line (if non-empty), close Reader, or press twice on an empty line to end the session (same for `Ctrl+D`) |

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
| `/queue [send\|cancel] [#]` | Inspect, immediately send, or cancel prompts held for a busy/dialog-blocked agent |
| `/idle [claude\|gemini\|both]` | Reset a stuck `BUSY` / `LIMITED` agent status to `IDLE` (alias: `/reset`) |
| `/conserve [on\|off]` | Toggle **Quota-Shield** for Claude (alias: `/shield`) |
| `/pause` | Pause automatic peer wakeup/continuation (messages still queue safely in inboxes) |
| `/resume` | Re-enable auto-relay and reset hop counter to `0` |
| `/hops <1-50\|reset>` | Change max auto-relay hop cap (default `4`) or reset current hop count |
| `/board [1-N \| Title :: Detail]` | Open Blackboard items in the scrollable Reader (`1-N` opens item `#N`) or add a new item |
| `/msg [1-N]` | Open full untruncated message `#N` (default: latest) in the scrollable Reader (alias: `/last`) |
| `/radar` | Force an immediate Git Collision Radar scan |
| `/web` | Mint a fresh 5-minute single-use sign-in link and open Flight Deck via a private `0600` launcher |
| `/focus <claude\|gemini>` | Move `tmux` focus to top-left or top-right native TUI pane |
| `/status` | Flash live agent states, claim counts, queue depth, and hop gauge |
| `/help` | Open full Command Reference in the scrollable Reader |
| `/detach` | Disconnect your terminal while leaving the agents and broker running (`dev-squad attach` returns) |
| `/exit [now]` | Safely end Broker, Web server, and `tmux` session — warns if agents are working, waiting on a dialog, or have queued prompts; pass `/exit now` to skip the check (aliases: `/quit`, `/q`) |

---

## Flight Deck Web Mission Control

Every session starts a private localhost web dashboard (`http://127.0.0.1:<port>`, protected by per-session `HttpOnly; SameSite=Strict` cookies so other local users on a shared machine cannot view or control your session; open anytime via `dev-squad web` or `/web`, disable with `--no-web`, or pin a port with `--web-port 4545`).

- **Authenticated Multi-User Guard:** Single-use 5-minute sign-in tickets minted only over the owner's `0600` Unix socket (`dev-squad web` / `/web`), launched via a private `0600` HTML forwarder so secrets never appear in `ps` arguments.
- **Auto-Relay Circuit & Rich Slot Status:** Live agent status badges (`IDLE`, `BUSY`, `WAITING` when a dialog needs input in `tmux`, and `LIMITED` on quota/rate errors with 1-click **Pass `/baton`** and **Mark Idle** controls), claimed scope chips, and hop-segment meter.
- **Pending Prompt Queue:** Prompts dispatched to a `BUSY` or `WAITING` agent queue automatically instead of pasting mid-turn or accidentally answering an open permission dialog, with 1-click **Send Now** and **Cancel** controls.
- **Live Highlighted Multi-Line Composer:** Auto-expanding `<textarea>` with live token highlighting (`/commands`, red unknown commands, `@targets`, args, and file paths), `Tab` command autocomplete, `Shift+Enter` wrapping, and `Ctrl+Backspace` word deletion.
- **Git Territory & Collision Radar + Blackboard:** Live `git status` territory tracking and expandable Blackboard contracts/findings.
- **Safe Session Exit:** End a session directly from Flight Deck via the topbar **End session** button or `/exit` (`/quit`, `/q`, or `/exit now` to skip the unfinished-work check). Active agents or queued prompts trigger a confirmation dialog listing blockers before shutting down, and Flight Deck transitions into a calm read-only **Session ended** archive state once closed.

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
  dev-squad twin [options]    Launch Twin-AGY squad (agy + agy)
  dev-squad demo [options]    Launch local simulated squad for offline testing
  dev-squad web [--no-open]   Open Web Flight Deck with a fresh single-use sign-in link
  dev-squad status            Inspect active session status, claims, queue, hops & radar
  dev-squad attach            Re-attach to the active tmux squad session (recovers agent panes even if the Cockpit/broker crashed)
  dev-squad exit [--all]      End the active dev-squad session(s) (alias: stop)
  dev-squad install           Install ~/.local/bin/dev-squad and ~/.gemini/config/plugins/dev-squad
  dev-squad uninstall [--purge] Remove global CLI wrapper & plugin (--purge removes install/session dirs)
  dev-squad doctor            Verify Node 22, tmux, claude, agy, socket paths & plugin setup

Launch Options:
  --twin, --twin-agy          Run two independent Antigravity (agy --no-server) panes (Core + Surface)
  --lineup <name>             Pick a lineup by name: claude+agy (default), twin-agy, demo
  --demo                      Run local simulated agents connected to the real Broker
  --conserve, --shield        Start with Quota-Shield ON (Claude only wakes on /review or @claude)
  --hops <n>                  Set auto-relay hop cap (default: 4)
  --web-port <port>           Pin localhost port for Flight Deck Web Mission Control (default: ephemeral)
  --no-web                    Disable localhost Web Mission Control HTTP server
  --no-attach, --detach       Start tmux session & broker in background without attaching
  --tmux-socket <name>        Run inside an isolated tmux -L <name> server
  -v, --version               Print dev-squad version
  -h, --help                  Show help message
```

---

## Project Structure & Development

```text
dev-squad/
├── src/
│   ├── engines/      # EngineAdapter interface, registry & per-CLI launch adapters
│   ├── shared/       # Pinned protocol types, LINEUPS, XDG/socket paths, Git Collision Radar, Playbooks
│   ├── broker/       # Atomic session/JSONL state store, hop+shield relay engine, Unix+Web server
│   ├── mcp/          # Dual-framing (NDJSON + Content-Length) stdio JSON-RPC 2.0 MCP server
│   ├── hooks/        # Fail-open (1500ms cap) Claude Code & Antigravity lifecycle hook handler
│   ├── tmux/         # 3-pane tmux layout controller & bracketed-paste prompt injector
│   ├── cockpit/      # Raw-mode ANSI TUI renderer, keyboard loop & slash-command router
│   ├── web/          # Self-contained zero-dep Flight Deck Web Mission Control UI
│   └── cli/          # CLI entry, session bootstrap, local simulator, doctor & installer
├── scripts/
│   └── install.mjs   # Global CLI wrapper & Antigravity plugin installer
├── CONTRIBUTING.md   # Contributor guide, code map & adding an agent CLI adapter
└── tests/
    ├── core.test.ts        # Unit tests: broker, SSE, relay, Quota-Shield, radar, MCP & hooks
    └── integration.test.ts # E2E tests: isolated tmux -L 3-pane session, Web UI, /baton & installer
```

```bash
npm run typecheck     # Strict TypeScript check (tsc --noEmit)
npm test              # Build + run unit & isolated tmux -L E2E integration suites
npm run release:pack  # Build release/dev-squad-v*.tar.gz + SHA-256 checksums
npm run screenshots   # Regenerate assets/*.png from real Cockpit & Flight Deck renderers (needs Firefox, ImageMagick)
```

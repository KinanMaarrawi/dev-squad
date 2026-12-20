# `dev-squad`

**Zero-dependency multi-agent `tmux` cockpit, Unix-socket broker, MCP blackboard, live Git Collision Radar, and localhost Web Flight Deck for Claude Code (`claude`) and Antigravity (`agy`).**

`dev-squad` launches real native coding-agent TUIs side-by-side on any repository with a raw-mode ANSI **Squad Cockpit** at the bottom and a live **Flight Deck Web Mission Control** in your browser—while writing **zero tracking files** into your target repository.

---

## Highlights

- **Zero Runtime Dependencies:** Built strictly on Node.js 22 `node:*` standard library modules (`node:http`, `node:net`, `node:fs`, `node:child_process`, `node:readline`, `node:crypto`, `node:test`).
- **Quota-Smart Squad Topologies:**
  - **`dev-squad` (`claude + agy`):** Classic dual-species split—Claude Code (*Core, Backend & Domain Logic*) + Antigravity (*Surface, Tooling & Verification*).
  - **`dev-squad twin` (`agy + agy`):** **Twin-AGY** mode running two isolated `agy --no-server` embedded servers (*AGY-Core* + *AGY-Surface*) when you're conserving or out of Claude quota.
  - **`dev-squad demo` (`sim + sim`):** Zero-token interactive simulated agents wired into the real Broker, MCP Blackboard, and Git Collision Radar so you can try every playbook immediately for free.
  - **Quota-Shield (`/conserve` or `--conserve`):** Prevents background peer status/handoff chatter from waking Claude; Claude only wakes on explicit `/review` requests or direct `@claude` prompts.
  - **Pass the Baton (`/baton`):** Seamless mid-flight quota rescue—captures live `git status`, `git diff --stat`, claimed scopes, open Blackboard contracts, and recent squad messages into a structured Baton Packet, transfers file claims to the surviving agent, enables Quota-Shield, and dispatches full solo takeover.
- **Guarded Auto-Relay (Zero Copy-Paste, Zero Infinite Loops):**
  - **Idle peer:** Automatically woken via `tmux` bracketed-paste injection (`load-buffer` + `paste-buffer -p`).
  - **Busy peer:** Atomically continues on turn completion via fail-open `Stop` lifecycle hooks (`{"decision":"block"}` on Claude Code, `{"decision":"continue"}` on Antigravity).
  - **Hop Cap:** Capped at `4` hops by default (`--hops <n>` or `/hops <n>`), automatically resetting to `0` whenever you send a prompt.
- **Shared Squad Blackboard & Live Git Collision Radar (6 MCP Tools):**
  - `peer_send`, `peer_inbox`, `peer_status`, `claim_scope`, `squad_board`, and `git_radar`.
  - Cross-checks both agents' `claim_scope` patterns against live `git status --porcelain` edits to warn immediately on overlapping claims or undeclared dirty files.
- **Flight Deck Web Mission Control:** Served automatically on `http://127.0.0.1:<port>` via zero-dep SSE (`/events`) with live hop circuitry, Territory & Collision Radar, Squad Blackboard, packet stream, and 1-click playbook triggers.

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

## Quick Start

```bash
# 1. Install devDependencies, compile, and install global CLI + Antigravity plugin
npm install
npm run install:global

# 2. Verify environment & plugin health
dev-squad doctor

# 3. Try the zero-token interactive simulator right away!
dev-squad demo

# 4. Launch Twin-AGY mode (zero Claude tokens — two distinct Antigravity roles)
dev-squad twin

# 5. Launch classic Claude Code + Antigravity squad (optionally with Quota-Shield)
dev-squad
dev-squad --conserve
```

---

## Cockpit Commands & Multi-Agent Playbooks

Inside the bottom **Squad Cockpit** (or the Web Flight Deck command bar):

| Input / Command | Action |
| :--- | :--- |
| `Tab` | Cycle active dispatch target (`@BOTH` → `@CLAUDE` → `@GEMINI`) |
| `@both <prompt>` / `@claude <prompt>` / `@gemini <prompt>` | Dispatch prompt to target pane(s) and reset relay hop count to `0` |
| `/split <feature>` | **Parallel Split Playbook:** Dispatches tailored Core vs. Surface instructions with mandatory `claim_scope` & `squad_board` contract handshake |
| `/duel <topic>` | **Adversarial Duel Playbook:** 2-round read-only architectural/bug critique where both agents form independent theses and cross-examine via auto-relay |
| `/review [@claude\|@gemini\|ref]` | **Review Mode Playbook:** Strict read-only `git diff` audit reporting `[bug]`, `[contract]`, `[security]`, `[edge-case]` with exact `file:line` refs |
| `/baton [note]` | **Quota Rescue Playbook:** Packages live `git status`, `git diff --stat`, file claims, and Blackboard state to pass full ownership to the surviving agent |
| `/conserve [on\|off]` | Toggle **Quota-Shield** so background chatter never wakes Claude |
| `/pause` / `/resume` | Pause auto-relay or resume & reset hop counter to `0` |
| `/hops <n\|reset>` | Adjust max auto-relay hop cap (default `4`) or reset hops |
| `/board Title :: Detail` | Post a task or note directly onto the Shared Squad Blackboard |
| `/radar` | Trigger immediate Git Collision Radar scan |
| `/web` | Show the live localhost Flight Deck Web Mission Control URL |
| `/focus <claude\|gemini>` | Jump `tmux` cursor focus to a specific pane (or click any pane with the mouse) |
| `/quit` | Cleanly shut down Broker, Web Flight Deck, and `tmux` session |

---

## CLI Reference

```bash
dev-squad                   # Launch claude + agy 3-pane squad in current directory
dev-squad twin              # Launch agy + agy (Core + Surface) 3-pane squad
dev-squad demo              # Launch zero-token interactive simulator squad
dev-squad status            # Show active session status, claims, hops, radar & Web URL
dev-squad attach            # Re-attach to active tmux session for current repo
dev-squad stop [--all]      # Stop active session for current repo (or all active sessions)
dev-squad install           # Install/refresh ~/.local/bin/dev-squad & ~/.gemini/config plugin
dev-squad doctor            # Run full diagnostics
```

## Verification

```bash
npm run typecheck
npm test
```

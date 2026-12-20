# `dev-squad` Implementation Plan

## How to Resume Later

When you are ready to build `dev-squad`:

1. **Terminal 1 (Claude Code):**
   ```bash
   cd /home/kinan/Documents/dev-squad
   claude
   ```
   Copy and paste the prompt from `CLAUDE_PROMPT.md`.

2. **Terminal 2 (Antigravity / Gemini):**
   - **Option A — Resume this planning conversation:**
     ```bash
     cd /home/kinan/Documents/dev-squad
     agy -r cb06eed7-dd54-478d-9c1a-14691bed4d9b
     ```
     Then type: `pasted, begin your work` (and mention whether to run `git init`).
   - **Option B — Start a brand-new Antigravity session:**
     ```bash
     cd /home/kinan/Documents/dev-squad
     agy
     ```
     Then type:
     > `Read AGENTS.md, IMPLEMENTATION_PLAN.md, and CLAUDE_PROMPT.md. I just pasted CLAUDE_PROMPT.md into Claude Code in another terminal. Run git init, then execute Gemini's full scope (Component 1 + Component 3 + global install + verification) in Build Mode.`

---

## Goal Description

Build **`dev-squad`**, a globally installed, deadline-proof CLI orchestrator that launches **Claude Code (`claude`)** and **Antigravity (`agy`)** side-by-side in a shared `tmux` workspace on the current repository, accompanied by a bottom **Squad Cockpit** pane.

From the Cockpit, you can dispatch prompts to **`@both`**, **`@claude`**, or **`@gemini`** (or click directly into either agent's real native TUI at any time for tool approvals, scrolling, or native slash commands). Under the hood, both agents are connected to a per-session local **Broker Daemon** via **MCP tools** and **Lifecycle Hooks**, enabling direct structured agent-to-agent messaging (`peer_send`, `peer_inbox`, `peer_status`, `claim_scope`) and automatic wakeup/continuation capped by configurable loop guardrails—with **zero files written into your target repository**.

### Reliability-First Engineering Decisions
1. **Zero external runtime npm dependencies:** Built strictly on Node.js 22 standard library modules (`node:http`, `node:net`, `node:fs`, `node:child_process`, `node:readline`, `node:crypto`, `node:test`). Only `typescript` and `@types/node` exist as `devDependencies`.
2. **Pinned interpreter (`#!/usr/bin/node` v22.22.2):** Global wrapper at `~/.local/bin/dev-squad` pins `/usr/bin/node` explicitly so project-local `nvm`, `fnm`, or Python `.venv` activation in target repos can never break it.
3. **Short Unix domain sockets:** Sockets live in `$XDG_RUNTIME_DIR/dev-squad/<id>.sock` (fallback `/tmp/dev-squad-<uid>/<id>.sock`) to stay well below Linux's 108-byte `UNIX_PATH_MAX` limit, while session logs/metadata live in `~/.local/state/dev-squad/sessions/<id>/`.
4. **Fail-open hooks:** All Claude and Antigravity hook calls enforce a hard 1500ms socket timeout and exit `0` with `{}` on any error, guaranteeing an agent turn never deadlocks even if a broker shuts down.

---

## Parallel Build Ownership (Claude vs. Gemini)

Following `AGENTS.md`, the codebase is partitioned with **zero overlapping files** so both agents can build concurrently:

- **Claude (`Core & Logic`):**
  - `src/shared/protocol.ts`
  - `src/shared/paths.ts`
  - `src/broker/state.ts`
  - `src/broker/relay.ts`
  - `src/broker/server.ts`
  - `src/mcp/jsonrpc.ts`
  - `src/mcp/server.ts`
  - `src/hooks/handler.ts`
  - `tests/core.test.ts`
- **Gemini (`Surface, Research & Verification`):**
  - `package.json`, `tsconfig.json`, `.gitignore`
  - `scripts/install.mjs`
  - `src/tmux/controller.ts`, `src/tmux/injector.ts`
  - `src/cockpit/app.ts`, `src/cockpit/render.ts`, `src/cockpit/commands.ts`
  - `src/cli/index.ts`, `src/cli/bootstrap.ts`, `src/cli/doctor.ts`
  - `tests/integration.test.ts`
  - `README.md`

---

## Architecture & Data Flow

```mermaid
flowchart TB
    subgraph TMUX["tmux 3-Pane Session (dev-squad-<repo>-<id>)"]
        direction LR
        CLAUDE["Top-Left Pane: Native claude TUI<br/>(--mcp-config + --settings + --append-system-prompt-file)"]
        AGY["Top-Right Pane: Native agy --no-server TUI<br/>(DEV_SQUAD_SESSION_ID + ~/.gemini/config/plugins/dev-squad)"]
        COCKPIT["Bottom Pane: dev-squad Cockpit TUI<br/>(@both | @claude | @gemini, live peer feed, /split, /review, /pause, /hops)"]
    end

    subgraph DAEMON["Local Session Broker (Unix Socket HTTP + SSE)"]
        STATE["Session State & JSONL Store<br/>(~/.local/state/dev-squad/sessions/<id>/)"]
        RELAY["Auto-Relay Guardrail Engine<br/>(default 4 max hops, pause toggle, dedup wakeDispatched)"]
    end

    COCKPIT <-->|"POST /messages/user, /relay/config<br/>GET /events (SSE)"| DAEMON
    CLAUDE <-->|"MCP stdio (peer_send, peer_inbox, peer_status, claim_scope)<br/>Hooks (UserPromptSubmit, Stop)"| DAEMON
    AGY <-->|"MCP stdio (peer_send, peer_inbox, peer_status, claim_scope)<br/>Hooks (SessionStart, PreInvocation, Stop)"| DAEMON
    RELAY -->|"Idle peer: tmux bracketed-paste wakeup"| CLAUDE
    RELAY -->|"Idle peer: tmux bracketed-paste wakeup"| AGY
    RELAY -.->|"Busy peer: delivered atomically on Stop hook"| CLAUDE
    RELAY -.->|"Busy peer: delivered atomically on Stop hook"| AGY
```

### How Peer-to-Peer Delivery Avoids Race Conditions & Infinite Loops
1. **When Target Peer is `idle`:** `peer_send` records the message, checks `relay.enabled && relay.hopCount < relay.maxHops`, sets `wakeDispatched = true`, increments `hopCount`, and triggers `onWakeAgent` (which uses `tmux load-buffer` + `paste-buffer -p` + `send-keys Enter` into the idle peer's pane instructing it to call `peer_inbox()`).
2. **When Target Peer is `busy`:** `peer_send` queues the message with `wakeDispatched = false`. When the busy peer finishes its current turn, its `Stop` hook calls `POST /relay/poll-stop`. The broker atomically claims unread/unwoken messages, increments `hopCount`, and returns the platform-native continuation payload (`{"decision": "block", "reason": "..."}` for Claude Code; `{"decision": "continue", "reason": "..."}` for Antigravity) so the peer processes the message immediately without dropping context.
3. **Loop Guardrails:** `hopCount` resets to `0` whenever **you** send a prompt from the Cockpit (or run `/resume`). Once `hopCount` reaches `maxHops` (default `4`), further peer messages stay safely queued in the inbox and the Cockpit displays a notice (`Relay cap 4/4 reached — send a prompt or /resume to continue`).

---

## Pinned Shared Contract (`src/shared/*`)

Both agents build against this exact TypeScript boundary (`"module": "NodeNext"`, ESM `.js` import specifiers):

```ts
// src/shared/protocol.ts
export type AgentId = 'claude' | 'gemini';
export type DispatchTarget = 'claude' | 'gemini' | 'both';
export type AgentRunStatus = 'starting' | 'idle' | 'busy' | 'offline';
export type PeerMessageKind =
  | 'handoff'
  | 'question'
  | 'review_request'
  | 'review_result'
  | 'status';

export interface PeerMessage {
  id: string;
  ts: string;
  from: AgentId | 'user' | 'system';
  to: AgentId | 'both';
  kind: PeerMessageKind | 'user_prompt' | 'system_notice';
  summary: string;
  body: string;
  filesChanged?: string[];
  hop: number;
  wakeDispatched: boolean;
  readAt?: string;
}

export interface AgentState {
  id: AgentId;
  status: AgentRunStatus;
  updatedAt: string;
  claimedFiles: string[];
  claimNote?: string;
  lastSummary?: string;
}

export interface RelayState {
  enabled: boolean;
  hopCount: number;
  maxHops: number;
  pausedReason?: string;
}

export interface SessionSnapshot {
  sessionId: string;
  workspaceRoot: string;
  tmuxSessionName: string;
  createdAt: string;
  agents: Record<AgentId, AgentState>;
  relay: RelayState;
  recentMessages: PeerMessage[];
}

export interface WakeRequest {
  sessionId: string;
  target: AgentId;
  prompt: string;
  messageId: string;
  hop: number;
  maxHops: number;
}

export interface WakeResult {
  delivered: boolean;
  reason?: string;
}

export type WakeHandler = (req: WakeRequest) => Promise<WakeResult>;

export function buildDualAgentPrompt(agent: AgentId, workspaceRoot: string): string;
```

### Pinned Broker Unix-Socket HTTP API
- `GET /health` -> `{ ok: true, sessionId: string }`
- `GET /snapshot` -> `SessionSnapshot`
- `GET /events` -> SSE stream (`event: snapshot`) for real-time Cockpit rendering
- `POST /messages/peer` -> `{ from: AgentId, to: AgentId, kind: PeerMessageKind, summary: string, body: string, filesChanged?: string[] }` -> `{ message: PeerMessage, wakeTriggered: boolean, relay: RelayState }`
- `POST /messages/user` -> `{ target: DispatchTarget, text: string, resetHops?: boolean }` -> `{ message: PeerMessage, relay: RelayState }`
- `POST /inbox` -> `{ agent: AgentId, unreadOnly?: boolean, markRead?: boolean }` -> `{ messages: PeerMessage[] }`
- `POST /agents/status` -> `{ agent: AgentId, status: AgentRunStatus, lastSummary?: string }` -> `{ agent: AgentState }`
- `POST /agents/claim` -> `{ agent: AgentId, files: string[], note?: string }` -> `{ agent: AgentState, conflicts: string[] }`
- `POST /relay/config` -> `{ enabled?: boolean, maxHops?: number, resetHops?: boolean }` -> `{ relay: RelayState }`
- `POST /relay/poll-stop` -> `{ agent: AgentId }` -> `{ shouldContinue: boolean, prompt?: string, hop?: number, maxHops?: number, messages?: PeerMessage[] }`

---

## Component Breakdown

### Component 1: Build Tooling & Project Scaffold (Owner: Gemini)
- **`package.json`:** ESM (`"type": "module"`), `"bin": { "dev-squad": "./dist/cli/index.js" }`, scripts: `build` (`tsc`), `typecheck` (`tsc --noEmit`), `test` (`npm run build && node --test dist/tests/*.test.js`), `install:global` (`npm run build && node scripts/install.mjs`). Zero runtime `dependencies`; `devDependencies` limited to `typescript` and `@types/node`.
- **`tsconfig.json`:** Strict Node 22 ESM configuration (`"target": "ES2023"`, `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"rootDir": "."`, `"outDir": "dist"`, `"strict": true`).
- **`.gitignore`:** Ignores `node_modules/`, `dist/`, `*.tsbuildinfo`.
- **`scripts/install.mjs`:**
  - Writes `~/.local/bin/dev-squad` wrapper pinned to `#!/usr/bin/node` pointing at compiled `dist/cli/index.js`.
  - Installs/updates `~/.gemini/config/plugins/dev-squad/` (`plugin.json`, `mcp_config.json`, `hooks.json`) and merges `"dev-squad": { "enabled": true }` non-destructively into `~/.gemini/config/config.json`.

### Component 2: Shared Contracts, Broker, MCP Server & Hooks (Owner: Claude)
- **`src/shared/protocol.ts` & `src/shared/paths.ts`:** Shared types, dual-agent system prompt builder, XDG state paths, short Unix socket paths.
- **`src/broker/state.ts`, `src/broker/relay.ts`, `src/broker/server.ts`:** Atomic `session.json` + `messages.jsonl` persistence, file-claim overlap detection, hop-capped auto-relay engine, Unix-socket HTTP + SSE server.
- **`src/mcp/jsonrpc.ts` & `src/mcp/server.ts`:** Stdio JSON-RPC 2.0 MCP server exposing `peer_send`, `peer_inbox`, `peer_status`, `claim_scope` (graceful no-op outside active `dev-squad` sessions).
- **`src/hooks/handler.ts`:** Unified fail-open hook binary for both Claude Code (`SessionStart`, `UserPromptSubmit`, `Stop`) and Antigravity (`SessionStart`, `PreInvocation`, `Stop`).
- **`tests/core.test.ts`:** Unit tests for broker routes, SSE, hop limits, busy vs. idle relay, MCP framing, and hook schemas.

### Component 3: `tmux` Orchestrator, Cockpit TUI & Global CLI (Owner: Gemini)
- **`src/tmux/controller.ts` & `src/tmux/injector.ts`:** 3-pane `tmux` layout (`top-left`: `claude`, `top-right`: `agy --no-server`, `bottom`: Cockpit), mouse support, border titles, safe bracketed-paste prompt injection.
- **`src/cockpit/app.ts`, `src/cockpit/render.ts`, `src/cockpit/commands.ts`:** Live SSE feed, `Tab` target cycling (`BOTH` / `CLAUDE` / `GEMINI`), `@both` / `@claude` / `@gemini` inline prefixes, `/split`, `/review`, `/pause`, `/resume`, `/hops`, `/focus`, `/status`, `/quit`.
- **`src/cli/index.ts`, `src/cli/bootstrap.ts`, `src/cli/doctor.ts`:** `dev-squad` launcher, `dev-squad install`, `dev-squad doctor`, `dev-squad status`, `dev-squad stop`.
- **`tests/integration.test.ts` & `README.md`:** Isolated `tmux -L` E2E integration tests and user documentation.

---

## Verification Commands

```bash
npm run typecheck
npm test
npm run install:global
dev-squad doctor
```

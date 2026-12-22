# Contributing to `dev-squad`

Thanks for helping improve `dev-squad`. The project is intentionally **zero-dependency at runtime** (Node.js 22+ built-ins only; `typescript` and `@types/node` are the only dev dependencies) and keeps **zero tracking or config files** inside target repositories.

---

## Development Setup

Requirements:
- Linux or macOS
- Node.js `>= 22.0.0`
- `tmux`

```bash
git clone https://github.com/KinanMaarrawi/dev-squad.git
cd dev-squad
npm install
npm run typecheck
```

## Running Tests

Build once, then run the unit suite and isolated-tmux E2E suite:

```bash
npm run build
node --test dist/tests/core.test.js
node --test dist/tests/integration.test.js
```

> **Running inside a live `dev-squad` pane:** unset `DEV_SQUAD_*` first so the test suite does not inherit the live session's socket or state directory:
> ```bash
> unset DEV_SQUAD_SESSION_ID DEV_SQUAD_SOCKET DEV_SQUAD_AGENT DEV_SQUAD_LINEUP DEV_SQUAD_STATE_DIR DEV_SQUAD_RUNTIME_DIR
> npm run build
> node --test dist/tests/core.test.js &
> node --test dist/tests/integration.test.js &
> wait
> ```

To test CLI launch/attach/exit manually without touching your active session, use an isolated `tmux -L` server with temp directories:

```bash
DEV_SQUAD_STATE_DIR=/tmp/dsq-state DEV_SQUAD_RUNTIME_DIR=/tmp/dsq-rt \
  node dist/src/cli/index.js demo --no-attach --tmux-socket dsq-manual-test
```

Never add runtime dependencies to `package.json`, and keep `npm run typecheck`, both test suites, and `npm run release:pack` green before opening a PR.

---

## Code Map

```text
src/
├── engines/   # EngineAdapter interface, registry (ENGINES), and per-CLI launch adapters
├── shared/    # Protocol types, LINEUPS, slash-command catalog, XDG/socket paths, Git Radar, playbooks
├── broker/    # Atomic session.json + messages.jsonl store, relay engine, PromptDispatcher, Unix+Web HTTP/SSE server, WebAuth
├── mcp/       # Dual-framing (NDJSON + Content-Length) stdio JSON-RPC 2.0 MCP server (6 tools)
├── hooks/     # Fail-open lifecycle hook CLI + platform handlers (PLATFORMS)
├── tmux/      # 3-pane tmux layout controller, bracketed-paste injector, and pane screen classifier
├── cockpit/   # Raw-mode ANSI TUI renderer, multi-line editor, keyboard loop, and slash-command router
├── web/       # Self-contained Flight Deck Web Mission Control HTML/CSS/JS
└── cli/       # CLI entrypoint, session bootstrap, local demo simulator, doctor, and global installer
scripts/
├── install.mjs             # Writes ~/.local/bin/dev-squad and installs the Antigravity plugin
├── install.sh              # One-line release tarball + SHA-256 installer
├── pack-release.mjs        # Builds release/dev-squad-*.tar.gz + .sha256 checksums
└── capture-screenshots.mjs # Regenerates assets/*.png from the real Cockpit and Flight Deck renderers
tests/
├── core.test.ts            # Unit tests: broker, relay, Quota-Shield, radar, MCP, hooks, screen classifier, exit guard
└── integration.test.ts     # Isolated tmux -L E2E tests: 3-pane workspace, Web Flight Deck, safe exit, installer & tarball
```

---

## Add an Agent CLI

> **Current support:** Only **Claude Code (`claude`)** and **Antigravity (`agy`)** (plus the built-in demo simulator `sim`) are supported today. No other CLIs (such as Codex, Aider, etc.) are shipped yet.
>
> **Architecture constraints:**
> - `dev-squad` has **exactly two agent slots** with fixed wire IDs `"claude"` (Core) and `"gemini"` (Surface), regardless of which engine fills each slot.
> - Any added CLI must support **stdio MCP servers** so it can connect to `dist/src/mcp/server.js`.

Adding a new CLI takes four focused changes:

### 1. Register the engine ID and a lineup (`src/shared/protocol.ts`)

Add your new engine string literal to `AgentEngine` and add one or more named entries to `LINEUPS`:

```ts
export type AgentEngine = 'claude' | 'agy' | 'sim' | 'your-cli';
```

Every key in `LINEUPS` is accepted automatically by `dev-squad --lineup <name>` with no CLI argument parsing changes.

### 2. Implement an `EngineAdapter` (`src/engines/<id>.ts` and `src/engines/index.ts`)

Create `src/engines/<id>.ts` implementing `EngineAdapter` from `src/engines/types.ts`:

```ts
export interface LaunchContext {
  /** The slot this engine fills. "claude" means Core and "gemini" means Surface, whatever runs there. */
  agent: AgentId;
  sessionId: string;
  sessionDir: string;
  socketPath: string;
  workspaceRoot: string;
  lineup: SquadLineup;
  nodeBin: string;
  /** Compiled `src` folder; holds mcp/server.js and hooks/handler.js. */
  distRoot: string;
}

export interface EngineAdapter {
  id: AgentEngine;
  label: string;
  /** Executable to look for on PATH; `dev-squad doctor` reports it. Omit for built-in engines. */
  binary?: string;
  /**
   * Writes any config the CLI needs and returns the shell command for its pane.
   * Quote every path. Throw an Error with advice for the user when it cannot start.
   */
  buildCommand(ctx: LaunchContext): string;
}
```

Register the adapter in `ENGINES` in `src/engines/index.ts` (TypeScript enforces exhaustive registration).
- Write per-session configs inside `ctx.sessionDir` (mode `0o600`), never into `ctx.workspaceRoot`.
- Quote every path with `shellQuote()` from `src/shared/shell.ts`.
- If the same engine can run in both slots (like `twin-agy`), prefix per-slot config filenames using `ctx.agent` so the two panes never collide.
- Setting `binary` causes `dev-squad doctor` to check for it on `PATH` automatically.

### 3. Map lifecycle hooks (`src/hooks/handler.ts`)

Add a `PlatformHandler` entry to `PLATFORMS` in `src/hooks/handler.ts` that maps your CLI's lifecycle hook events into broker status updates (`idle`, `busy`, `waiting`, `limited`, `offline`) and calls `POST /relay/poll-stop` when a turn completes.

- Hooks must stay **strictly fail-open** (never block or crash an agent turn outside a `dev-squad` session or on broker timeout).
- A CLI without lifecycle hooks can still work via the broker's screen watchdog, though status transitions will be slower and less precise than hook-driven reporting.

### 4. Verify screen classification (`src/tmux/injector.ts` and `tests/core.test.ts`)

This is the **safety-critical** step: `PromptDispatcher` relies on `classifyPaneScreen()` in `src/tmux/injector.ts` so `dev-squad` never pastes a prompt or hits Enter into an open interactive confirmation dialog.

- Verify that `classifyPaneScreen()` accurately distinguishes your CLI's:
  - idle input box (`state: 'ready'`)
  - busy/thinking state (`state: 'busy'`)
  - permission/selection dialog (`state: 'dialog'`)
- Add real captured pane screens for your CLI to `tests/core.test.ts`.

---

## Packaging & Screenshots

```bash
npm run release:pack  # Builds release/dev-squad-v<version>.tar.gz + dev-squad.tar.gz + .sha256
npm run screenshots   # Regenerates assets/tmux-workspace.png and assets/web-flight-deck.png (requires Firefox + ImageMagick)
```

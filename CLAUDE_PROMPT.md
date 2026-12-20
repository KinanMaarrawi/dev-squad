# Starting Prompt for Claude Code

Paste everything inside the block below into **Claude Code** (`claude`) inside `/home/kinan/Documents/dev-squad`, then tell **Antigravity (`agy`)** `"pasted, begin your work"`:

````markdown
Read `AGENTS.md` first and follow Build Mode strictly. We are building `dev-squad` in parallel with Gemini (Antigravity) working concurrently in this same directory right now.

### Product Context
`dev-squad` launches native `claude` and `agy` interactive TUIs side-by-side in a 3-pane `tmux` layout with a bottom Cockpit TUI, zero files written to target repos, and a local per-session Unix-socket Broker + MCP server + Lifecycle Hooks for guarded auto-relay peer messaging.
For maximum reliability, the runtime uses **ONLY Node.js 22 built-in `node:*` standard library modules** (zero external runtime dependencies) compiled via TypeScript (`"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"outDir": "dist"`, strict mode — always use `.js` extensions on relative imports).

### Strict Parallel File Ownership
Gemini is concurrently creating `git init`, `package.json`, `tsconfig.json`, `.gitignore`, `scripts/*`, `src/tmux/*`, `src/cockpit/*`, `src/cli/*`, `tests/integration.test.ts`, and `README.md` (and running `npm install` for `typescript` + `@types/node`).
**DO NOT create or modify any of Gemini's files, nor `CLAUDE_PROMPT.md` or `IMPLEMENTATION_PLAN.md`.**

Your exclusive scope (Core & Logic):
1. `src/shared/protocol.ts`  <-- WRITE FIRST so Gemini can compile against it
2. `src/shared/paths.ts`     <-- WRITE SECOND
3. `src/broker/state.ts`
4. `src/broker/relay.ts`
5. `src/broker/server.ts`
6. `src/mcp/jsonrpc.ts`
7. `src/mcp/server.ts`
8. `src/hooks/handler.ts`
9. `tests/core.test.ts` (using `node:test` and `node:assert/strict`)

### Pinned Shared Contracts (Must Match Exactly)

#### 1. `src/shared/protocol.ts`
Export these exact types + helper:
```ts
export type AgentId = 'claude' | 'gemini';
export type DispatchTarget = 'claude' | 'gemini' | 'both';
export type AgentRunStatus = 'starting' | 'idle' | 'busy' | 'offline';
export type PeerMessageKind = 'handoff' | 'question' | 'review_request' | 'review_result' | 'status';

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
`buildDualAgentPrompt` returns concise system instructions encoding the `AGENTS.md` dual-agent rules (Claude = Core & Logic; Gemini = Surface, Research & Verification; check `git status`; strict scope; hands off git state) and instructing the agent to coordinate directly with its peer using the `dev-squad` MCP tools (`peer_send`, `peer_inbox`, `peer_status`, `claim_scope`) instead of asking the human to copy/paste outputs.

#### 2. `src/shared/paths.ts`
Export:
- `getStateRoot(): string` (`process.env.DEV_SQUAD_STATE_DIR || path.join(os.homedir(), '.local', 'state', 'dev-squad')`)
- `getSessionsDir(): string` (`path.join(getStateRoot(), 'sessions')`)
- `getSessionDir(sessionId: string): string`
- `getRuntimeDir(): string` (`process.env.DEV_SQUAD_RUNTIME_DIR || (process.env.XDG_RUNTIME_DIR ? path.join(process.env.XDG_RUNTIME_DIR, 'dev-squad') : path.join(os.tmpdir(), `dev-squad-${process.getuid?.() ?? 0}`))`, `0o700`)
- `getBrokerSocketPath(sessionId: string): string` (`path.join(getRuntimeDir(), `${sessionId}.sock`)` — short path under 108-byte `UNIX_PATH_MAX`)
- `resolveActiveSession(opts?: { sessionId?: string; socketPath?: string; workspaceRoot?: string }): { sessionId: string; sessionDir: string; socketPath: string } | null` (checks explicit opts -> `DEV_SQUAD_SOCKET` / `DEV_SQUAD_SESSION_ID` env vars -> scans active `session.json` matching `realpath(workspaceRoot)` with live socket file).

#### 3. `src/broker/server.ts` (+ `state.ts`, `relay.ts`)
Export:
```ts
export interface BrokerServerOptions {
  sessionId: string;
  workspaceRoot: string;
  tmuxSessionName: string;
  maxHops?: number; // default 4
  relayEnabled?: boolean; // default true
  onWakeAgent?: WakeHandler;
}

export interface RunningBroker {
  socketPath: string;
  sessionDir: string;
  getSnapshot(): SessionSnapshot;
  close(): Promise<void>;
}

export async function startBrokerServer(options: BrokerServerOptions): Promise<RunningBroker>;
export async function brokerRequest<T = unknown>(socketPath: string, method: 'GET' | 'POST', route: string, body?: unknown, timeoutMs?: number): Promise<T>;
```
Persist atomic `session.json` + append-only `messages.jsonl` in `getSessionDir(sessionId)`.
Expose JSON HTTP routes over the Unix socket:
- `GET /health` -> `{ ok: true, sessionId }`
- `GET /snapshot` -> `SessionSnapshot` (keep up to 100 recent messages in snapshot)
- `GET /events` -> SSE (`text/event-stream`) emitting `event: snapshot\ndata: <json>\n\n` on connect and after every state/message mutation
- `POST /messages/peer` -> `{ from: AgentId, to: AgentId, kind: PeerMessageKind, summary: string, body: string, filesChanged?: string[] }` -> records message; if target agent's status is `'idle'` and `relay.enabled && relay.hopCount < relay.maxHops`, sets `wakeDispatched = true`, increments `relay.hopCount` (if already at `maxHops`, record `pausedReason: 'hop_limit_reached'`), and awaits `onWakeAgent` with a concise prompt telling `to` to call `peer_inbox()` and handle `<from>`'s `<kind>`: `"<summary>"`. If `onWakeAgent` returns `delivered: false` (or is unset), revert `wakeDispatched = false` and decrement `hopCount` so the message remains eligible for `poll-stop`. Returns `{ message: PeerMessage, wakeTriggered: boolean, relay: RelayState }`.
- `POST /messages/user` -> `{ target: DispatchTarget, text: string, resetHops?: boolean }` -> appends `'user_prompt'` message to feed, resets `relay.hopCount = 0` and clears `pausedReason` when `resetHops !== false`. Returns `{ message: PeerMessage, relay: RelayState }`.
- `POST /inbox` -> `{ agent: AgentId, unreadOnly?: boolean, markRead?: boolean }` -> returns messages addressed to `agent` or `'both'` (excluding `from === agent`); marks `readAt` when `markRead !== false`. Returns `{ messages: PeerMessage[] }`.
- `POST /agents/status` -> `{ agent: AgentId, status: AgentRunStatus, lastSummary?: string }` -> `{ agent: AgentState }`.
- `POST /agents/claim` -> `{ agent: AgentId, files: string[], note?: string }` -> updates `claimedFiles` and detects overlap against the other agent's `claimedFiles`. Returns `{ agent: AgentState, conflicts: string[] }`.
- `POST /relay/config` -> `{ enabled?: boolean, maxHops?: number, resetHops?: boolean }` -> `{ relay: RelayState }`.
- `POST /relay/poll-stop` -> `{ agent: AgentId }` -> finds messages to `agent` (from the peer, i.e. `from === 'claude' || from === 'gemini'`) where `!readAt && !wakeDispatched`. If found AND `relay.enabled && relay.hopCount < relay.maxHops`, atomically marks them `wakeDispatched = true` and `readAt = now`, increments `relay.hopCount`, keeps `agent` status `'busy'`, and returns `{ shouldContinue: true, prompt, hop: relay.hopCount, maxHops: relay.maxHops, messages }`. Otherwise marks `agent` status `'idle'` (and if unread peer messages exist when `hopCount >= maxHops`, sets `relay.pausedReason = 'hop_limit_reached'`) and returns `{ shouldContinue: false }`.

#### 4. `src/mcp/server.ts` (+ `jsonrpc.ts`)
Export `runMcpStdioServer(opts?: { agent?: AgentId; socketPath?: string; sessionId?: string; workspaceRoot?: string }): Promise<void>` and invoke it when executed directly as a script (`--agent claude|gemini`).
- Support both newline-delimited JSON-RPC 2.0 (MCP stdio 2024-11-05 / 2025-03-26) AND `Content-Length` framed stdio (auto-detect based on whether input starts with `Content-Length:` or `{`, replying in matching framing; default newline-delimited JSON).
- Handle `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`.
- Expose 4 tools:
  1. `peer_send` (`to?: 'claude' | 'gemini'` defaulting to the opposite of caller `DEV_SQUAD_AGENT`, `kind`, `summary`, `body`, `filesChanged?`)
  2. `peer_inbox` (`unreadOnly?: boolean`)
  3. `peer_status` (returns full peer status, claimed scopes, and relay hop state from `GET /snapshot`)
  4. `claim_scope` (`files: string[]`, `note?: string`)
- If no active `dev-squad` session resolves (`resolveActiveSession` returns `null`), `tools/list` still succeeds and `tools/call` returns a clean informational text result (`"Not running inside an active dev-squad session."`) with `isError: false` so standalone CLI runs never error.

#### 5. `src/hooks/handler.ts`
Export `runHookCli(argv?: string[]): Promise<void>` and invoke when executed directly (`node dist/hooks/handler.js --platform <claude|agy> --event <SessionStart|PreInvocation|UserPromptSubmit|Stop>`).
- **Hard fail-open rule:** Read stdin JSON with timeout, call broker with `timeoutMs: 1500`; if `DEV_SQUAD_SESSION_ID` / `DEV_SQUAD_SOCKET` is unset or any error occurs, write `{}` to stdout and exit `0`.
- **Antigravity (`--platform agy`) strict protojson camelCase stdout schemas:**
  - `SessionStart`: set `gemini` status `'idle'`, emit `{"injectSteps":[{"systemMessage":{"systemMessage": "<buildDualAgentPrompt('gemini', workspaceRoot)>"}}]}`.
  - `PreInvocation`: when stdin `invocationNum === 0`, set `gemini` status `'busy'`; always emit `{}`.
  - `Stop`: if stdin `continuationActive === true` or (stdin `terminationReason` is present and `terminationReason !== 'NO_TOOL_CALL'`), set `gemini` status `'idle'` and emit `{}`. Otherwise call `POST /relay/poll-stop` for `'gemini'`; if `shouldContinue`, emit `{"decision":"continue","reason": result.prompt}`, else emit `{}`.
- **Claude Code (`--platform claude`) stdout schemas:**
  - `SessionStart`: set `claude` status `'idle'`, emit `{}`.
  - `UserPromptSubmit`: set `claude` status `'busy'`, emit `{}`.
  - `Stop`: if stdin `stop_hook_active === true`, set `claude` status `'idle'` and emit `{}`. Otherwise call `POST /relay/poll-stop` for `'claude'`; if `shouldContinue`, emit `{"decision":"block","reason": result.prompt}`, else emit `{}`.

#### 6. Verification
Write thorough unit tests in `tests/core.test.ts` testing broker routes, SSE events, 4-hop cap & reset, busy (`poll-stop`) vs idle (`onWakeAgent`) relay semantics, file-claim conflicts, MCP JSON-RPC tool calls, and both `agy` & `claude` hook payloads. Once Gemini lands `package.json` / `tsconfig.json`, verify with `npm run typecheck` and `npm test`, and finish with the 3-line Build Mode summary from `AGENTS.md`.
````

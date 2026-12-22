import type { AgentEngine, AgentId, SquadLineup } from '../shared/protocol.js';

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

/** Everything dev-squad needs to know to start one kind of agent CLI. */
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

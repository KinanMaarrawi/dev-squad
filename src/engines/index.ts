import type { AgentEngine } from '../shared/protocol.js';
import { agyEngine } from './agy.js';
import { claudeEngine } from './claude.js';
import { simEngine } from './sim.js';
import type { EngineAdapter } from './types.js';

export type { EngineAdapter, LaunchContext } from './types.js';

export const ENGINES: Record<AgentEngine, EngineAdapter> = {
  claude: claudeEngine,
  agy: agyEngine,
  sim: simEngine,
};

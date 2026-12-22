export type AgentId = 'claude' | 'gemini';
export type DispatchTarget = 'claude' | 'gemini' | 'both';
/**
 * `waiting`: a dialog in the pane needs the human. `limited`: the agent cannot continue on its own
 * (usage limit, billing, sign-in), so peers do not wake it.
 */
export type AgentRunStatus =
  | 'starting'
  | 'idle'
  | 'busy'
  | 'waiting'
  | 'limited'
  | 'offline';
export type PeerMessageKind =
  | 'handoff'
  | 'question'
  | 'review_request'
  | 'review_result'
  | 'status';

export type SquadLineup = keyof typeof LINEUPS;
export type AgentEngine = 'claude' | 'agy' | 'sim';

export interface AgentProfile {
  id: AgentId;
  displayName: string;
  engine: AgentEngine;
  roleTitle: string;
  badge: string;
}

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
  /** Set once every addressee has read the message. */
  readAt?: string;
  readBy?: Partial<Record<AgentId, string>>;
}

export interface AgentState {
  id: AgentId;
  status: AgentRunStatus;
  /** Short human explanation of the status, when there is something to explain. */
  statusReason?: string;
  updatedAt: string;
  claimedFiles: string[];
  claimNote?: string;
  lastSummary?: string;
  profile?: AgentProfile;
}

export interface RelayState {
  enabled: boolean;
  hopCount: number;
  maxHops: number;
  pausedReason?: string;
  conserveClaude?: boolean;
}

export type BoardItemKind = 'contract' | 'task' | 'finding' | 'decision' | 'baton';
export type BoardItemStatus = 'open' | 'agreed' | 'done' | 'blocked';

export interface BoardItem {
  id: string;
  ts: string;
  updatedAt: string;
  author: AgentId | 'user' | 'system';
  kind: BoardItemKind;
  title: string;
  detail: string;
  status: BoardItemStatus;
  files?: string[];
  owner?: AgentId | 'both';
}

export interface DirtyFileRadarEntry {
  path: string;
  gitCode: string;
  claimedBy: AgentId[];
  state: 'claimed' | 'unclaimed' | 'conflict';
}

export interface GitRadarSnapshot {
  scannedAt: string;
  isGitRepo: boolean;
  branch: string;
  dirtyFiles: DirtyFileRadarEntry[];
  claimConflicts: string[];
  undeclaredEdits: string[];
  diffStat: {
    filesChanged: number;
    insertions: number;
    deletions: number;
    summaryLine: string;
  };
}

export interface SessionSnapshot {
  sessionId: string;
  workspaceRoot: string;
  tmuxSessionName: string;
  createdAt: string;
  lineup: SquadLineup;
  webUrl?: string;
  agents: Record<AgentId, AgentState>;
  relay: RelayState;
  recentMessages: PeerMessage[];
  board: BoardItem[];
  radar?: GitRadarSnapshot;
  queuedPrompts?: QueuedPrompt[];
}

/** A user prompt held back until its agent can take it. */
export interface QueuedPrompt {
  id: string;
  agent: AgentId;
  text: string;
  createdAt: string;
  reason: string;
}

/** What an agent's pane currently shows. */
export interface PaneProbe {
  state: 'ready' | 'busy' | 'dialog' | 'unknown' | 'gone';
  /** The question being asked, when a dialog is open. */
  detail?: string;
  /** Visible text, used to tell a still screen from a changing one. */
  screen?: string;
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
  /** Accepted, but held until these agents are free. */
  queued?: AgentId[];
  blocked?: 'dialog';
}

/** Dispatchers may return nothing; `delivered: false` is reported to the caller. */
export type DispatchResult = WakeResult | void;

export type WakeHandler = (req: WakeRequest) => Promise<WakeResult>;

/** Who sits in each slot. `dev-squad --lineup <name>` accepts every key. */
export const LINEUPS = {
  'claude+agy': {
    claude: {
      id: 'claude',
      displayName: 'Claude',
      engine: 'claude',
      roleTitle: 'Core, Backend & Domain Logic',
      badge: 'CLAUDE',
    },
    gemini: {
      id: 'gemini',
      displayName: 'Gemini',
      engine: 'agy',
      roleTitle: 'Surface, Tooling & Verification',
      badge: 'AGY',
    },
  },
  'twin-agy': {
    claude: {
      id: 'claude',
      displayName: 'AGY-Core',
      engine: 'agy',
      roleTitle: 'Core, Architecture & Logic',
      badge: 'ALPHA/AGY',
    },
    gemini: {
      id: 'gemini',
      displayName: 'AGY-Surface',
      engine: 'agy',
      roleTitle: 'Surface, Verification & Adversarial Review',
      badge: 'OMEGA/AGY',
    },
  },
  demo: {
    claude: {
      id: 'claude',
      displayName: 'Sim-Core',
      engine: 'sim',
      roleTitle: 'Simulated Core & Domain Architect',
      badge: 'SIM/CORE',
    },
    gemini: {
      id: 'gemini',
      displayName: 'Sim-Surface',
      engine: 'sim',
      roleTitle: 'Simulated Surface, Tests & Challenger',
      badge: 'SIM/SURF',
    },
  },
} satisfies Record<string, Record<AgentId, AgentProfile>>;

export const DEFAULT_LINEUP: SquadLineup = 'claude+agy';

export function parseLineup(raw: string | undefined): SquadLineup | undefined {
  return raw !== undefined && Object.hasOwn(LINEUPS, raw) ? (raw as SquadLineup) : undefined;
}

export function getLineupProfiles(
  lineup: SquadLineup = DEFAULT_LINEUP,
): Record<AgentId, AgentProfile> {
  return structuredClone(LINEUPS[lineup]);
}

export function normalizeClaimPattern(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/');
  if (cleaned === '.' || /^\.\/+$/.test(cleaned)) return '*';
  return cleaned.replace(/^\.\//, '').replace(/\/+$/, '');
}

// Only * and ? are magic: brackets and braces are common in real paths (e.g. app/[id]/page.tsx).
function hasGlob(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

/** Matches the glob itself and, if it names a directory, everything below it. */
function globMatches(glob: string, target: string): boolean {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith('**/', i)) {
      source += '(?:[^/]+/)*';
      i += 2;
    } else if (glob.startsWith('**', i)) {
      source += '.*';
      i += 1;
    } else if (glob[i] === '*') {
      source += '[^/]*';
    } else if (glob[i] === '?') {
      source += '[^/]';
    } else {
      source += glob[i]!.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}(?:/.*)?$`).test(target);
}

/** The literal directory in front of the first wildcard; '' means the workspace root. */
function globBase(glob: string): string {
  const literal = glob.slice(0, glob.search(/[*?]/));
  return literal.slice(0, Math.max(0, literal.lastIndexOf('/')));
}

function isSameOrInside(child: string, parent: string): boolean {
  return parent === '' || child === parent || child.startsWith(`${parent}/`);
}

export function pathsOverlap(patternA: string, patternB: string): boolean {
  const cleanA = normalizeClaimPattern(patternA).replace(/\/\*\*?$/, '');
  const cleanB = normalizeClaimPattern(patternB).replace(/\/\*\*?$/, '');
  if (!cleanA || !cleanB) return false;
  if (cleanA === '*' || cleanB === '*') return true;

  const globA = hasGlob(cleanA);
  const globB = hasGlob(cleanB);
  if (globA && globB) {
    // Two globs: err towards reporting an overlap when their directories nest.
    const baseA = globBase(cleanA);
    const baseB = globBase(cleanB);
    return isSameOrInside(baseA, baseB) || isSameOrInside(baseB, baseA);
  }
  if (globA || globB) {
    const glob = globA ? cleanA : cleanB;
    const literal = globA ? cleanB : cleanA;
    const base = globBase(glob);
    return (
      globMatches(glob, literal) || (base !== '' && isSameOrInside(base, literal))
    );
  }
  return isSameOrInside(cleanA, cleanB) || isSameOrInside(cleanB, cleanA);
}

export function findClaimOverlaps(filesA: string[], filesB: string[]): string[] {
  const conflicts = new Set<string>();
  for (const a of filesA) {
    for (const b of filesB) {
      if (pathsOverlap(a, b)) {
        const na = normalizeClaimPattern(a);
        const nb = normalizeClaimPattern(b);
        conflicts.add(na.length >= nb.length ? na : nb);
      }
    }
  }
  return [...conflicts].sort();
}

export function buildDualAgentPrompt(
  agent: AgentId,
  workspaceRoot: string,
  lineup: SquadLineup = 'claude+agy',
): string {
  const profiles = getLineupProfiles(lineup);
  const self = profiles[agent];
  const peerId: AgentId = agent === 'claude' ? 'gemini' : 'claude';
  const peer = profiles[peerId];

  const roleResponsibility =
    agent === 'claude'
      ? 'Default Ownership (Core & Logic): backend, domain logic, data models/state, APIs, complex refactors, deep debugging.'
      : 'Default Ownership (Surface, Research & Verification): UI/frontend, CLI/route wiring, integration/E2E tests, whole-repo audits, scripts/tooling, docs.';

  return [
    `# dev-squad Active Session — You are ${self.displayName} (slot: "${agent}", ${self.roleTitle})`,
    `Workspace: ${workspaceRoot}`,
    `Peer Agent: ${peer.displayName} (slot: "${peerId}", ${peer.roleTitle}) is working concurrently in this repository.`,
    '',
    '## Dual-Agent Coordination Rules',
    `1. ${roleResponsibility} Direct user prompts override default splits.`,
    '2. Claim your files BEFORE editing via MCP `claim_scope(files, note)` so the Live Git Collision Radar can prevent edit collisions.',
    '3. Check `git status` and `git_radar()` before editing. Never modify or revert dirty files belonging to your peer.',
    '4. Protect shared boundaries: post shared types, schemas, tasks, or review findings to `squad_board(...)` instead of creating `PLAN.md` / `HANDOFF.md` files in the repo.',
    '5. Hands off Git history (`git commit`, `git checkout`, `git reset`, `git stash`, `git clean`) unless the user explicitly asks.',
    '6. Communicate directly with your peer using MCP `peer_send(kind, summary, body, filesChanged)` and read incoming messages via `peer_inbox()` — never ask the human to copy/paste messages between panes.',
  ].join('\n');
}

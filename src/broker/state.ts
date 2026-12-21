import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type GitScan,
  buildRadarSnapshot,
  emptyGitScan,
  scanGitAsync,
} from '../shared/git-radar.js';
import { getSessionDir } from '../shared/paths.js';
import {
  type AgentId,
  type AgentRunStatus,
  type AgentState,
  type BoardItem,
  type BoardItemKind,
  type BoardItemStatus,
  type DispatchTarget,
  type GitRadarSnapshot,
  type PeerMessage,
  type PeerMessageKind,
  type RelayState,
  type SessionSnapshot,
  type SquadLineup,
  findClaimOverlaps,
  getLineupProfiles,
  normalizeClaimPattern,
} from '../shared/protocol.js';

export interface SessionStoreOptions {
  sessionId: string;
  workspaceRoot: string;
  tmuxSessionName: string;
  lineup?: SquadLineup;
  maxHops?: number;
  relayEnabled?: boolean;
  conserveClaude?: boolean;
  webUrl?: string;
  maxRetainedMessages?: number;
}

const DEFAULT_MAX_RETAINED_MESSAGES = 500;

interface PersistedSessionFile {
  sessionId: string;
  workspaceRoot: string;
  tmuxSessionName: string;
  createdAt: string;
  lineup: SquadLineup;
  webUrl?: string;
  agents: Record<AgentId, AgentState>;
  relay: RelayState;
  board: BoardItem[];
}

function isUnreadBy(msg: PeerMessage, agent: AgentId): boolean {
  return !msg.readBy?.[agent];
}

/** `readAt` is only set once every agent the message was addressed to has read it. */
function markReadBy(msg: PeerMessage, agent: AgentId, at: string): void {
  msg.readBy = { ...msg.readBy, [agent]: at };
  const addressees: AgentId[] =
    msg.to === 'both'
      ? (['claude', 'gemini'] as const).filter((id) => id !== msg.from)
      : [msg.to];
  if (addressees.every((id) => msg.readBy?.[id])) msg.readAt = at;
}

export class SessionStateStore {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly tmuxSessionName: string;
  readonly sessionDir: string;
  readonly createdAt: string;
  readonly lineup: SquadLineup;
  webUrl?: string;

  private readonly sessionJsonPath: string;
  private readonly messagesJsonlPath: string;
  private readonly maxRetainedMessages: number;
  private tmpSeq = 0;
  private agents: Record<AgentId, AgentState>;
  private relay: RelayState;
  private messages: PeerMessage[] = [];
  private board: BoardItem[] = [];
  private gitScan: GitScan = emptyGitScan('git not scanned yet');
  private scanInFlight?: Promise<void>;

  constructor(options: SessionStoreOptions) {
    this.sessionId = options.sessionId;
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.tmuxSessionName = options.tmuxSessionName;
    this.lineup = options.lineup ?? 'claude+agy';
    this.webUrl = options.webUrl;
    this.maxRetainedMessages = Math.max(
      10,
      options.maxRetainedMessages ?? DEFAULT_MAX_RETAINED_MESSAGES,
    );
    this.sessionDir = getSessionDir(this.sessionId);
    fs.mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });

    this.sessionJsonPath = path.join(this.sessionDir, 'session.json');
    this.messagesJsonlPath = path.join(this.sessionDir, 'messages.jsonl');

    const now = new Date().toISOString();
    this.createdAt = now;
    const profiles = getLineupProfiles(this.lineup);

    this.agents = {
      claude: {
        id: 'claude',
        status: 'starting',
        updatedAt: now,
        claimedFiles: [],
        profile: profiles.claude,
      },
      gemini: {
        id: 'gemini',
        status: 'starting',
        updatedAt: now,
        claimedFiles: [],
        profile: profiles.gemini,
      },
    };

    this.relay = {
      enabled: options.relayEnabled ?? true,
      hopCount: 0,
      maxHops: options.maxHops ?? 4,
      conserveClaude: options.conserveClaude ?? false,
    };

    this.persistSessionFile();
    if (!fs.existsSync(this.messagesJsonlPath)) {
      fs.writeFileSync(this.messagesJsonlPath, '', { mode: 0o600 });
    }
  }

  setWebUrl(url: string | undefined): void {
    this.webUrl = url;
    this.persistSessionFile();
  }

  getAgent(agent: AgentId): AgentState {
    return structuredClone(this.agents[agent]);
  }

  getRelay(): RelayState {
    return structuredClone(this.relay);
  }

  getBoard(): BoardItem[] {
    return structuredClone(this.board);
  }

  /** Latest completed git scan combined with the current claims. Never runs git. */
  getRadar(): GitRadarSnapshot {
    return buildRadarSnapshot(this.gitScan, this.agents);
  }

  /** Rescan git in the background; concurrent callers share one scan. */
  refreshRadar(): Promise<void> {
    this.scanInFlight ??= scanGitAsync(this.workspaceRoot)
      .then((scan) => {
        // On a timeout keep the last known files, but say that they are stale.
        this.gitScan =
          scan.error && this.gitScan.isGitRepo
            ? { ...this.gitScan, error: scan.error }
            : scan;
      })
      .finally(() => {
        this.scanInFlight = undefined;
      });
    return this.scanInFlight;
  }

  getSnapshot(): SessionSnapshot {
    return {
      sessionId: this.sessionId,
      workspaceRoot: this.workspaceRoot,
      tmuxSessionName: this.tmuxSessionName,
      createdAt: this.createdAt,
      lineup: this.lineup,
      webUrl: this.webUrl,
      agents: structuredClone(this.agents),
      relay: structuredClone(this.relay),
      recentMessages: structuredClone(this.messages.slice(-100)),
      board: structuredClone(this.board),
      radar: this.getRadar(),
    };
  }

  setAgentStatus(
    agent: AgentId,
    status: AgentRunStatus,
    lastSummary?: string,
    statusReason?: string,
  ): AgentState {
    const current = this.agents[agent];
    current.status = status;
    if (statusReason) current.statusReason = statusReason;
    else delete current.statusReason;
    current.updatedAt = new Date().toISOString();
    if (lastSummary !== undefined) {
      current.lastSummary = lastSummary;
    }
    this.persistSessionFile();
    return structuredClone(current);
  }

  claimFiles(
    agent: AgentId,
    files: string[],
    note?: string,
  ): { agent: AgentState; conflicts: string[] } {
    const normalized = [
      ...new Set(
        files
          .map((f) => this.toWorkspacePath(f))
          .filter((f) => f.length > 0),
      ),
    ];
    const current = this.agents[agent];
    current.claimedFiles = normalized;
    current.claimNote = note;
    current.updatedAt = new Date().toISOString();

    const otherId: AgentId = agent === 'claude' ? 'gemini' : 'claude';
    const conflicts = findClaimOverlaps(
      current.claimedFiles,
      this.agents[otherId].claimedFiles,
    );

    this.persistSessionFile();
    return {
      agent: structuredClone(current),
      conflicts,
    };
  }

  private toWorkspacePath(claim: string): string {
    const trimmed = claim.trim();
    return normalizeClaimPattern(
      path.isAbsolute(trimmed)
        ? path.relative(this.workspaceRoot, trimmed) || '.'
        : trimmed,
    );
  }

  updateRelayConfig(patch: {
    enabled?: boolean;
    maxHops?: number;
    resetHops?: boolean;
    conserveClaude?: boolean;
  }): RelayState {
    if (typeof patch.enabled === 'boolean') {
      this.relay.enabled = patch.enabled;
      if (!patch.enabled) {
        this.relay.pausedReason = 'paused_by_user';
      } else if (this.relay.pausedReason === 'paused_by_user') {
        delete this.relay.pausedReason;
      }
    }
    if (typeof patch.maxHops === 'number' && Number.isFinite(patch.maxHops) && patch.maxHops >= 1) {
      this.relay.maxHops = Math.floor(patch.maxHops);
      if (
        this.relay.hopCount < this.relay.maxHops &&
        this.relay.pausedReason === 'hop_limit_reached'
      ) {
        delete this.relay.pausedReason;
      }
    }
    if (typeof patch.conserveClaude === 'boolean') {
      this.relay.conserveClaude = patch.conserveClaude;
      if (!patch.conserveClaude && this.relay.pausedReason === 'quota_shield_active') {
        delete this.relay.pausedReason;
      }
    }
    if (patch.resetHops) {
      this.relay.hopCount = 0;
      if (
        this.relay.pausedReason === 'hop_limit_reached' ||
        this.relay.pausedReason === 'quota_shield_active'
      ) {
        delete this.relay.pausedReason;
      }
    }
    this.persistSessionFile();
    return structuredClone(this.relay);
  }

  mutateRelay(mutator: (relay: RelayState) => void): RelayState {
    mutator(this.relay);
    this.persistSessionFile();
    return structuredClone(this.relay);
  }

  appendPeerMessage(input: {
    from: AgentId;
    to: AgentId;
    kind: PeerMessageKind;
    summary: string;
    body: string;
    filesChanged?: string[];
    hop: number;
    wakeDispatched: boolean;
  }): PeerMessage {
    const msg: PeerMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      ts: new Date().toISOString(),
      from: input.from,
      to: input.to,
      kind: input.kind,
      summary: input.summary,
      body: input.body,
      ...(input.filesChanged && input.filesChanged.length > 0
        ? { filesChanged: [...input.filesChanged] }
        : {}),
      hop: input.hop,
      wakeDispatched: input.wakeDispatched,
    };

    this.agents[input.from].lastSummary = `[${input.kind}] ${input.summary}`;
    this.agents[input.from].updatedAt = msg.ts;

    this.recordMessage(msg);
    this.persistSessionFile();
    return structuredClone(msg);
  }

  appendUserMessage(input: {
    target: DispatchTarget;
    text: string;
    resetHops?: boolean;
  }): { message: PeerMessage; relay: RelayState } {
    if (input.resetHops !== false) {
      this.relay.hopCount = 0;
      if (this.relay.enabled) {
        delete this.relay.pausedReason;
      }
    }

    const summary =
      input.text.length > 84 ? `${input.text.slice(0, 81)}...` : input.text;

    const msg: PeerMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      ts: new Date().toISOString(),
      from: 'user',
      to: input.target,
      kind: 'user_prompt',
      summary,
      body: input.text,
      hop: this.relay.hopCount,
      wakeDispatched: true,
    };

    this.recordMessage(msg);
    this.persistSessionFile();

    return {
      message: structuredClone(msg),
      relay: structuredClone(this.relay),
    };
  }

  appendSystemNotice(input: {
    summary: string;
    body: string;
    to?: AgentId | 'both';
  }): PeerMessage {
    const msg: PeerMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      ts: new Date().toISOString(),
      from: 'system',
      to: input.to ?? 'both',
      kind: 'system_notice',
      summary: input.summary,
      body: input.body,
      hop: this.relay.hopCount,
      wakeDispatched: true,
    };
    this.recordMessage(msg);
    return structuredClone(msg);
  }

  readInbox(input: {
    agent: AgentId;
    unreadOnly?: boolean;
    markRead?: boolean;
  }): PeerMessage[] {
    const now = new Date().toISOString();
    let mutated = false;
    const matched: PeerMessage[] = [];

    for (const msg of this.messages) {
      const addressed = msg.to === input.agent || msg.to === 'both';
      if (!addressed) continue;
      if (msg.from === input.agent) continue;
      const unread = isUnreadBy(msg, input.agent);
      if (input.unreadOnly && !unread) continue;

      if (input.markRead !== false && unread) {
        markReadBy(msg, input.agent, now);
        mutated = true;
      }
      matched.push(structuredClone(msg));
    }

    if (mutated) {
      this.rewriteMessagesJsonl();
    }
    return matched;
  }

  findUndeliveredPeerMessages(input: {
    agent: AgentId;
    filter?: (msg: PeerMessage) => boolean;
  }): {
    eligible: PeerMessage[];
    shieldedCount: number;
    allUnreadPeerCount: number;
  } {
    const allUnreadPeer = this.messages.filter((msg) => {
      const fromPeer =
        (msg.from === 'claude' || msg.from === 'gemini') &&
        msg.from !== input.agent;
      const addressed = msg.to === input.agent || msg.to === 'both';
      return fromPeer && addressed && isUnreadBy(msg, input.agent) && !msg.wakeDispatched;
    });

    const eligible = input.filter
      ? allUnreadPeer.filter(input.filter)
      : allUnreadPeer;

    return {
      eligible,
      shieldedCount: allUnreadPeer.length - eligible.length,
      allUnreadPeerCount: allUnreadPeer.length,
    };
  }

  setWakeDispatched(ids: string[], dispatched: boolean, hop: number): void {
    const wanted = new Set(ids);
    for (const msg of this.messages) {
      if (!wanted.has(msg.id)) continue;
      msg.wakeDispatched = dispatched;
      msg.hop = hop;
    }
    this.rewriteMessagesJsonl();
  }

  getMessage(id: string): PeerMessage | undefined {
    return structuredClone(this.messages.find((m) => m.id === id));
  }

  markMessagesDeliveredOnStop(
    agent: AgentId,
    messages: PeerMessage[],
    hop: number,
  ): PeerMessage[] {
    const now = new Date().toISOString();
    const ids = new Set(messages.map((m) => m.id));
    const updated: PeerMessage[] = [];
    for (const msg of this.messages) {
      if (ids.has(msg.id)) {
        msg.wakeDispatched = true;
        markReadBy(msg, agent, now);
        msg.hop = hop;
        updated.push(structuredClone(msg));
      }
    }
    if (updated.length > 0) {
      this.rewriteMessagesJsonl();
    }
    return updated;
  }

  upsertBoardItem(input: {
    id?: string;
    author: AgentId | 'user' | 'system';
    kind?: BoardItemKind;
    title?: string;
    detail?: string;
    status?: BoardItemStatus;
    files?: string[];
    owner?: AgentId | 'both';
  }): BoardItem | null {
    const now = new Date().toISOString();
    if (input.id) {
      const existing = this.board.find((item) => item.id === input.id);
      if (existing) {
        existing.title = input.title || existing.title;
        existing.detail = input.detail ?? existing.detail;
        existing.kind = input.kind || existing.kind;
        if (input.status) existing.status = input.status;
        if (input.files) existing.files = [...input.files];
        if (input.owner) existing.owner = input.owner;
        existing.updatedAt = now;
        this.persistSessionFile();
        return structuredClone(existing);
      }
    }

    if (!input.title) return null;

    const item: BoardItem = {
      id: input.id || `brd_${crypto.randomUUID().slice(0, 8)}`,
      ts: now,
      updatedAt: now,
      author: input.author,
      kind: input.kind ?? 'task',
      title: input.title,
      detail: input.detail ?? '',
      status: input.status ?? 'open',
      ...(input.files && input.files.length > 0 ? { files: [...input.files] } : {}),
      ...(input.owner ? { owner: input.owner } : {}),
    };
    this.board.push(item);
    this.persistSessionFile();
    return structuredClone(item);
  }

  private recordMessage(msg: PeerMessage): void {
    this.messages.push(msg);
    if (this.messages.length > this.maxRetainedMessages) {
      this.messages.splice(0, this.messages.length - this.maxRetainedMessages);
      this.rewriteMessagesJsonl();
    } else {
      this.appendMessageJsonl(msg);
    }
  }

  private persistSessionFile(): void {
    const payload: PersistedSessionFile = {
      sessionId: this.sessionId,
      workspaceRoot: this.workspaceRoot,
      tmuxSessionName: this.tmuxSessionName,
      createdAt: this.createdAt,
      lineup: this.lineup,
      webUrl: this.webUrl,
      agents: this.agents,
      relay: this.relay,
      board: this.board,
    };
    const tmpPath = `${this.sessionJsonPath}.tmp.${process.pid}.${++this.tmpSeq}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
    });
    fs.renameSync(tmpPath, this.sessionJsonPath);
  }

  private appendMessageJsonl(msg: PeerMessage): void {
    fs.appendFileSync(this.messagesJsonlPath, `${JSON.stringify(msg)}\n`, {
      mode: 0o600,
    });
  }

  private rewriteMessagesJsonl(): void {
    const tmpPath = `${this.messagesJsonlPath}.tmp.${process.pid}.${++this.tmpSeq}`;
    const content =
      this.messages.length > 0
        ? `${this.messages.map((m) => JSON.stringify(m)).join('\n')}\n`
        : '';
    fs.writeFileSync(tmpPath, content, { mode: 0o600 });
    fs.renameSync(tmpPath, this.messagesJsonlPath);
  }
}

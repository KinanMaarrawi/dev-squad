import {
  type AgentId,
  type PeerMessage,
  type PeerMessageKind,
  type RelayState,
  type WakeHandler,
} from '../shared/protocol.js';
import type { SessionStateStore } from './state.js';

/** How long a woken agent has to report in before queued messages are retried. */
const WAKE_GRACE_MS = 5_000;
/** After Esc the human is about to type, so nothing automatic may land in the input box. */
const INTERRUPT_GRACE_MS = 10_000;

/** Why automatic delivery to an agent is on hold. */
export type HoldReason = 'delivery' | 'interrupt';

export interface PeerSendResult {
  message: PeerMessage;
  wakeTriggered: boolean;
  relay: RelayState;
}

export interface PollStopResult {
  shouldContinue: boolean;
  prompt?: string;
  hop?: number;
  maxHops?: number;
  messages?: PeerMessage[];
}

export class RelayEngine {
  private readonly store: SessionStateStore;
  private readonly onWakeAgent?: WakeHandler;
  private readonly holds = new Map<AgentId, { timer: NodeJS.Timeout; reason: HoldReason }>();
  private readonly onHoldExpired?: (agent: AgentId) => void;

  constructor(
    store: SessionStateStore,
    onWakeAgent?: WakeHandler,
    onHoldExpired?: (agent: AgentId) => void,
  ) {
    this.store = store;
    this.onWakeAgent = onWakeAgent;
    this.onHoldExpired = onHoldExpired;
  }

  private isShieldedByQuotaConservation(target: AgentId, kind: PeerMessageKind): boolean {
    const relay = this.store.getRelay();
    if (!relay.conserveClaude) return false;
    if (target !== 'claude') return false;
    // Under Quota-Shield, only explicit review_request wakes Claude automatically.
    return kind !== 'review_request';
  }

  async handlePeerSend(input: {
    from: AgentId;
    to: AgentId;
    kind: PeerMessageKind;
    summary: string;
    body: string;
    filesChanged?: string[];
  }): Promise<PeerSendResult> {
    const currentRelay = this.store.getRelay();

    const message = this.store.appendPeerMessage({
      from: input.from,
      to: input.to,
      kind: input.kind,
      summary: input.summary,
      body: input.body,
      filesChanged: input.filesChanged,
      hop: currentRelay.hopCount,
      wakeDispatched: false,
    });

    // Quota-Shield gate
    if (this.isShieldedByQuotaConservation(input.to, input.kind)) {
      const relay = this.store.mutateRelay((r) => {
        if (!r.pausedReason) {
          r.pausedReason = 'quota_shield_active';
        }
      });
      return { message, wakeTriggered: false, relay };
    }

    const wakeTriggered = await this.wakeForPending(input.to);
    return {
      message: this.store.getMessage(message.id) ?? message,
      wakeTriggered,
      relay: this.store.getRelay(),
    };
  }

  /** The agent reported in, so any wake we sent has been consumed (or superseded). */
  noteAgentActivity(agent: AgentId): void {
    clearTimeout(this.holds.get(agent)?.timer);
    this.holds.delete(agent);
  }

  holdReason(agent: AgentId): HoldReason | undefined {
    return this.holds.get(agent)?.reason;
  }

  /** Pauses automatic delivery until the agent reports in or the grace period ends. */
  hold(agent: AgentId, reason: HoldReason): void {
    this.noteAgentActivity(agent);
    const timer = setTimeout(
      () => {
        this.holds.delete(agent);
        this.onHoldExpired?.(agent);
        void this.wakeForPending(agent);
      },
      reason === 'interrupt' ? INTERRUPT_GRACE_MS : WAKE_GRACE_MS,
    );
    timer.unref();
    this.holds.set(agent, { timer, reason });
  }

  dispose(): void {
    for (const { timer } of this.holds.values()) clearTimeout(timer);
    this.holds.clear();
  }

  /**
   * Wake an idle agent once for everything queued for it. Messages that arrive before the agent
   * reports back stay queued and are delivered by its Stop hook, or by the grace-period retry.
   */
  async wakeForPending(target: AgentId): Promise<boolean> {
    const relay = this.store.getRelay();
    if (!this.onWakeAgent || !relay.enabled) return false;
    if (this.store.getAgent(target).status !== 'idle') return false;

    const { eligible } = this.findUndelivered(target);
    const latest = eligible[eligible.length - 1];
    if (!latest) return false;

    if (relay.hopCount >= relay.maxHops) {
      if (relay.pausedReason !== 'hop_limit_reached') {
        this.store.mutateRelay((r) => {
          r.pausedReason = 'hop_limit_reached';
        });
      }
      return false;
    }

    if (this.holds.has(target)) return false;

    // Reserve the hop and the messages before awaiting tmux.
    const hop = relay.hopCount + 1;
    const ids = eligible.map((m) => m.id);
    this.store.mutateRelay((r) => {
      r.hopCount = hop;
      if (r.pausedReason === 'hop_limit_reached') delete r.pausedReason;
    });
    this.store.setWakeDispatched(ids, true, hop);
    this.hold(target, 'delivery');

    const sender =
      this.store.getAgent(latest.from as AgentId).profile?.displayName ?? latest.from;
    const more = eligible.length > 1 ? ` (+${eligible.length - 1} more queued)` : '';
    const prompt = `[dev-squad relay ${hop}/${relay.maxHops}] ${sender} (${latest.from}) sent a ${latest.kind}: "${latest.summary}"${more}. Call peer_inbox() right away to read and handle it.`;

    let delivered = false;
    try {
      const result = await this.onWakeAgent({
        sessionId: this.store.sessionId,
        target,
        prompt,
        messageId: latest.id,
        hop,
        maxHops: relay.maxHops,
      });
      delivered = result.delivered;
    } catch {
      delivered = false;
    }

    if (!delivered) {
      this.noteAgentActivity(target);
      const reverted = this.store.mutateRelay((r) => {
        r.hopCount = Math.max(0, r.hopCount - 1);
      });
      this.store.setWakeDispatched(ids, false, reverted.hopCount);
    }
    return delivered;
  }

  private findUndelivered(agent: AgentId): {
    eligible: PeerMessage[];
    shieldedCount: number;
    allUnreadPeerCount: number;
  } {
    return this.store.findUndeliveredPeerMessages({
      agent,
      filter: (msg) =>
        !this.isShieldedByQuotaConservation(agent, msg.kind as PeerMessageKind),
    });
  }

  pollStop(agent: AgentId): PollStopResult {
    const relay = this.store.getRelay();
    this.noteAgentActivity(agent);
    const { eligible, shieldedCount, allUnreadPeerCount } =
      this.findUndelivered(agent);

    if (eligible.length > 0 && relay.enabled && relay.hopCount < relay.maxHops) {
      const nextHop = relay.hopCount + 1;
      const updatedRelay = this.store.mutateRelay((r) => {
        r.hopCount = nextHop;
      });
      const delivered = this.store.markMessagesDeliveredOnStop(
        agent,
        eligible,
        nextHop,
      );
      this.store.setAgentStatus(agent, 'busy');

      const formattedMessages = delivered
        .map((m) => {
          const filesLine =
            m.filesChanged && m.filesChanged.length > 0
              ? `\nFiles changed: ${m.filesChanged.join(', ')}`
              : '';
          return `- From ${m.from} [${m.kind}] "${m.summary}":\n${m.body}${filesLine}`;
        })
        .join('\n\n');

      const prompt = [
        `[dev-squad auto-relay ${nextHop}/${updatedRelay.maxHops}] New peer message(s) arrived while you were working:`,
        '',
        formattedMessages,
        '',
        'Address the peer message(s) above. Reply via `peer_send` only if further coordination or review results are needed.',
      ].join('\n');

      return {
        shouldContinue: true,
        prompt,
        hop: nextHop,
        maxHops: updatedRelay.maxHops,
        messages: delivered,
      };
    }

    // Otherwise transition agent to idle
    this.store.setAgentStatus(agent, 'idle');

    if (eligible.length > 0 && relay.enabled && relay.hopCount >= relay.maxHops) {
      this.store.mutateRelay((r) => {
        r.pausedReason = 'hop_limit_reached';
      });
    } else if (shieldedCount > 0 && allUnreadPeerCount > 0) {
      this.store.mutateRelay((r) => {
        if (!r.pausedReason) {
          r.pausedReason = 'quota_shield_active';
        }
      });
    }

    return { shouldContinue: false };
  }
}

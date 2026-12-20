import {
  type AgentId,
  type PeerMessage,
  type PeerMessageKind,
  type RelayState,
  type WakeHandler,
} from '../shared/protocol.js';
import type { SessionStateStore } from './state.js';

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

  constructor(store: SessionStateStore, onWakeAgent?: WakeHandler) {
    this.store = store;
    this.onWakeAgent = onWakeAgent;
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
    const targetState = this.store.getAgent(input.to);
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

    if (targetState.status !== 'idle') {
      return {
        message,
        wakeTriggered: false,
        relay: this.store.getRelay(),
      };
    }

    if (!currentRelay.enabled) {
      return {
        message,
        wakeTriggered: false,
        relay: this.store.getRelay(),
      };
    }

    if (currentRelay.hopCount >= currentRelay.maxHops) {
      const relay = this.store.mutateRelay((r) => {
        r.pausedReason = 'hop_limit_reached';
      });
      return {
        message,
        wakeTriggered: false,
        relay,
      };
    }

    // Reserve hop and mark wakeDispatched prior to calling wake handler
    const nextHop = currentRelay.hopCount + 1;
    this.store.mutateRelay((r) => {
      r.hopCount = nextHop;
      if (r.pausedReason === 'hop_limit_reached') {
        delete r.pausedReason;
      }
    });
    const optimisticMsg =
      this.store.updateMessage(message.id, (m) => {
        m.wakeDispatched = true;
        m.hop = nextHop;
      }) ?? message;

    if (!this.onWakeAgent) {
      const revertedRelay = this.store.mutateRelay((r) => {
        r.hopCount = Math.max(0, r.hopCount - 1);
      });
      const revertedMsg =
        this.store.updateMessage(message.id, (m) => {
          m.wakeDispatched = false;
          m.hop = revertedRelay.hopCount;
        }) ?? optimisticMsg;
      return {
        message: revertedMsg,
        wakeTriggered: false,
        relay: revertedRelay,
      };
    }

    const senderName =
      this.store.getAgent(input.from).profile?.displayName ?? input.from;
    const prompt = `[dev-squad relay ${nextHop}/${currentRelay.maxHops}] ${senderName} (${input.from}) sent a ${input.kind}: "${input.summary}". Call peer_inbox() right away to read and handle it.`;

    try {
      const wakeResult = await this.onWakeAgent({
        sessionId: this.store.sessionId,
        target: input.to,
        prompt,
        messageId: message.id,
        hop: nextHop,
        maxHops: currentRelay.maxHops,
      });

      if (!wakeResult.delivered) {
        const revertedRelay = this.store.mutateRelay((r) => {
          r.hopCount = Math.max(0, r.hopCount - 1);
        });
        const revertedMsg =
          this.store.updateMessage(message.id, (m) => {
            m.wakeDispatched = false;
            m.hop = revertedRelay.hopCount;
          }) ?? optimisticMsg;
        return {
          message: revertedMsg,
          wakeTriggered: false,
          relay: revertedRelay,
        };
      }

      return {
        message: optimisticMsg,
        wakeTriggered: true,
        relay: this.store.getRelay(),
      };
    } catch {
      const revertedRelay = this.store.mutateRelay((r) => {
        r.hopCount = Math.max(0, r.hopCount - 1);
      });
      const revertedMsg =
        this.store.updateMessage(message.id, (m) => {
          m.wakeDispatched = false;
          m.hop = revertedRelay.hopCount;
        }) ?? optimisticMsg;
      return {
        message: revertedMsg,
        wakeTriggered: false,
        relay: revertedRelay,
      };
    }
  }

  pollStop(agent: AgentId): PollStopResult {
    const relay = this.store.getRelay();
    const { eligible, shieldedCount, allUnreadPeerCount } =
      this.store.claimUnreadPeerMessagesForStop({
        agent,
        filter: (msg) =>
          !this.isShieldedByQuotaConservation(
            agent,
            msg.kind as PeerMessageKind,
          ),
      });

    if (eligible.length > 0 && relay.enabled && relay.hopCount < relay.maxHops) {
      const nextHop = relay.hopCount + 1;
      const updatedRelay = this.store.mutateRelay((r) => {
        r.hopCount = nextHop;
      });
      const delivered = this.store.markMessagesDeliveredOnStop(eligible, nextHop);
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

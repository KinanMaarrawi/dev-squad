import crypto from 'node:crypto';
import type {
  AgentId,
  AgentRunStatus,
  DispatchResult,
  DispatchTarget,
  PaneProbe,
  QueuedPrompt,
  WakeHandler,
  WakeRequest,
  WakeResult,
} from '../shared/protocol.js';
import type { RelayEngine } from './relay.js';
import type { SessionStateStore } from './state.js';

const AGENTS: AgentId[] = ['claude', 'gemini'];
const MAX_QUEUED_PER_AGENT = 20;
/** Lets the agent's screen settle after its Stop hook before the next prompt is pasted. */
const FLUSH_DELAY_MS = 400;
const DIALOG_REASON = 'waiting for you to answer a dialog in its pane';

export interface PromptDispatcherOptions {
  store: SessionStateStore;
  paste?: (agent: AgentId, text: string) => Promise<DispatchResult>;
  wake?: WakeHandler;
  probe?: (agent: AgentId) => Promise<PaneProbe>;
  onChange: () => void;
}

interface Observation {
  state: PaneProbe['state'];
  screen: string;
  count: number;
}

/**
 * Owns everything typed into agent panes. Nothing is pasted while a dialog is open (Enter would
 * answer it), and prompts for a busy agent wait for its turn to end.
 */
export class PromptDispatcher {
  /** Set right after construction; the relay and the dispatcher need each other. */
  relay!: RelayEngine;
  private readonly queue: QueuedPrompt[] = [];
  private readonly locks = new Map<AgentId, Promise<unknown>>();
  private readonly seen = new Map<AgentId, Observation>();
  private readonly flushTimers = new Map<AgentId, NodeJS.Timeout>();
  private watchdog?: NodeJS.Timeout;
  private ticking = false;
  private disposed = false;

  constructor(private readonly options: PromptDispatcherOptions) {}

  list(): QueuedPrompt[] {
    return structuredClone(this.queue);
  }

  hasQueued(agent: AgentId): boolean {
    return this.queue.some((p) => p.agent === agent);
  }

  async dispatch(target: DispatchTarget, text: string): Promise<WakeResult> {
    const agents = target === 'both' ? AGENTS : [target];
    const results = await Promise.all(
      agents.map((agent) => this.exclusive(agent, () => this.deliverOrQueue(agent, text))),
    );
    this.options.onChange();
    const failures = results.flatMap((r, i) =>
      r.delivered ? [] : [`${agents[i]}: ${r.reason ?? 'not delivered'}`],
    );
    const queued = agents.filter((_, i) => results[i]!.queued);
    const blocked = results.some((r) => r.blocked) ? ('dialog' as const) : undefined;
    const queuedReason = results.find((r) => r.queued)?.reason;
    return {
      delivered: failures.length === 0,
      ...(failures.length > 0
        ? { reason: failures.join('; ') }
        : queuedReason
          ? { reason: queuedReason }
          : {}),
      ...(queued.length > 0 ? { queued } : {}),
      ...(blocked ? { blocked } : {}),
    };
  }

  cancel(id: string): boolean {
    const index = this.queue.findIndex((p) => p.id === id);
    if (index === -1) return false;
    this.queue.splice(index, 1);
    this.options.onChange();
    return true;
  }

  /** Sends a queued prompt even though the agent is busy. Returns null if it is no longer queued. */
  async sendNow(id: string): Promise<WakeResult | null> {
    const agent = this.queue.find((p) => p.id === id)?.agent;
    if (!agent) return null;
    const result = await this.exclusive(agent, async () => {
      const item = this.queue.find((p) => p.id === id);
      if (!item) return null;
      const probe = await this.probe(agent);
      if (probe?.state === 'dialog') {
        this.markWaiting(agent, probe);
        return { delivered: false, blocked: 'dialog' as const, reason: DIALOG_REASON };
      }
      return this.pasteQueued(item);
    });
    this.options.onChange();
    return result;
  }

  /** Relay wakes use the same guard and lock as user prompts. */
  async wake(req: WakeRequest): Promise<WakeResult> {
    if (!this.options.wake) return { delivered: false, reason: 'No agent panes attached' };
    return this.exclusive(req.target, async () => {
      if (this.hasQueued(req.target)) {
        return { delivered: false, reason: 'A user prompt is ahead in the queue' };
      }
      const probe = await this.probe(req.target);
      if (probe?.state === 'dialog') {
        this.markWaiting(req.target, probe);
        return { delivered: false, blocked: 'dialog', reason: DIALOG_REASON };
      }
      if (probe?.state === 'busy') return { delivered: false, reason: 'Still working' };
      return this.options.wake!(req);
    });
  }

  /** Call whenever an agent reports its own status: older screen observations no longer count. */
  noteReport(agent: AgentId): void {
    this.seen.delete(agent);
    if (this.store.getAgent(agent).status === 'idle') this.scheduleFlush(agent);
  }

  scheduleFlush(agent: AgentId): void {
    if (this.disposed || !this.hasQueued(agent) || this.flushTimers.has(agent)) return;
    const timer = setTimeout(() => {
      this.flushTimers.delete(agent);
      void this.flush(agent).catch(() => {});
    }, FLUSH_DELAY_MS);
    timer.unref();
    this.flushTimers.set(agent, timer);
  }

  startWatchdog(intervalMs: number): void {
    if (!this.options.probe) return;
    this.watchdog = setInterval(() => {
      if (this.ticking) return;
      this.ticking = true;
      void Promise.all(AGENTS.map((agent) => this.check(agent).catch(() => {}))).finally(() => {
        this.ticking = false;
      });
    }, intervalMs);
    this.watchdog.unref();
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.watchdog);
    for (const timer of this.flushTimers.values()) clearTimeout(timer);
    this.flushTimers.clear();
  }

  private get store(): SessionStateStore {
    return this.options.store;
  }

  private exclusive<T>(agent: AgentId, task: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(agent) ?? Promise.resolve()).then(task);
    this.locks.set(agent, run.catch(() => {}));
    return run;
  }

  private async probe(agent: AgentId): Promise<PaneProbe | undefined> {
    try {
      return await this.options.probe?.(agent);
    } catch {
      return undefined;
    }
  }

  private markWaiting(agent: AgentId, probe: PaneProbe): void {
    // A limited agent stays limited: its dialog is about the limit.
    const { status } = this.store.getAgent(agent);
    if (status === 'waiting' || status === 'limited') return;
    this.store.setAgentStatus(agent, 'waiting', undefined, probe.detail ?? 'Needs your answer');
    this.options.onChange();
  }

  private async deliverOrQueue(agent: AgentId, text: string): Promise<WakeResult> {
    const probe = await this.probe(agent);
    if (probe?.state === 'gone' || this.store.getAgent(agent).status === 'offline') {
      return { delivered: false, reason: 'the agent is not running' };
    }
    if (probe?.state === 'dialog') {
      this.markWaiting(agent, probe);
      return this.enqueue(agent, text, DIALOG_REASON, 'dialog');
    }
    const { status } = this.store.getAgent(agent);
    if (status === 'busy' || probe?.state === 'busy') {
      return this.enqueue(agent, text, 'waiting for its current turn to end');
    }
    // Only a visible input box proves that the reported dialog has been answered.
    if (status === 'waiting' && probe?.state !== 'ready') {
      return this.enqueue(agent, text, DIALOG_REASON, 'dialog');
    }
    if (this.hasQueued(agent)) return this.enqueue(agent, text, 'behind an earlier prompt');
    if (this.relay.holdReason(agent) === 'delivery') {
      return this.enqueue(agent, text, 'another message was just delivered');
    }
    return this.paste(agent, text);
  }

  private enqueue(
    agent: AgentId,
    text: string,
    reason: string,
    blocked?: 'dialog',
  ): WakeResult {
    if (this.queue.filter((p) => p.agent === agent).length >= MAX_QUEUED_PER_AGENT) {
      return { delivered: false, reason: `its queue is full (${MAX_QUEUED_PER_AGENT} prompts)` };
    }
    this.queue.push({
      id: `q_${crypto.randomUUID().slice(0, 8)}`,
      agent,
      text,
      createdAt: new Date().toISOString(),
      reason,
    });
    return { delivered: true, queued: [agent], reason, ...(blocked ? { blocked } : {}) };
  }

  private async paste(agent: AgentId, text: string): Promise<WakeResult> {
    if (!this.options.paste) return { delivered: false, reason: 'no agent panes attached' };
    const result = (await this.options.paste(agent, text)) ?? { delivered: true };
    // Until the agent reports back it still looks idle; a second paste would land mid-turn.
    if (result.delivered) this.relay.hold(agent, 'delivery');
    return result;
  }

  private async pasteQueued(item: QueuedPrompt): Promise<WakeResult> {
    const result = await this.paste(item.agent, item.text);
    if (result.delivered) {
      const index = this.queue.indexOf(item);
      if (index !== -1) this.queue.splice(index, 1);
    } else {
      item.reason = result.reason ?? 'delivery failed';
    }
    return result;
  }

  private async flush(agent: AgentId): Promise<void> {
    await this.exclusive(agent, async () => {
      const item = this.queue.find((p) => p.agent === agent);
      if (!item || this.disposed) return;
      if (this.store.getAgent(agent).status !== 'idle' || this.relay.holdReason(agent)) return;
      const probe = await this.probe(agent);
      if (probe?.state === 'dialog') {
        this.markWaiting(agent, probe);
        item.reason = DIALOG_REASON;
        return;
      }
      // Cancelled, or a new turn started, while the pane was being read.
      if (!this.queue.includes(item) || this.store.getAgent(agent).status !== 'idle') return;
      if (probe?.state === 'busy' || probe?.state === 'gone') return;
      await this.pasteQueued(item);
    });
    this.options.onChange();
  }

  /**
   * Hooks do not fire for everything (Esc, crashes, dialogs in Antigravity), so compare the
   * reported status with what is on screen and correct it once the screen has been stable.
   */
  private async check(agent: AgentId): Promise<void> {
    const before = this.store.getAgent(agent).updatedAt;
    const probe = await this.probe(agent);
    if (!probe || this.disposed) return;
    const current = this.store.getAgent(agent);
    if (current.updatedAt !== before) return;

    const screen = probe.state === 'ready' ? (probe.screen ?? '') : '';
    const last = this.seen.get(agent);
    const count = last && last.state === probe.state && last.screen === screen ? last.count + 1 : 1;
    this.seen.set(agent, { state: probe.state, screen, count });

    const set = (status: AgentRunStatus, reason?: string): void => {
      this.store.setAgentStatus(agent, status, undefined, reason);
      this.options.onChange();
    };
    const { status } = current;
    if (probe.state === 'dialog') {
      this.markWaiting(agent, probe);
    } else if (probe.state === 'gone') {
      if (count >= 2 && status !== 'offline') set('offline', 'Its pane has closed');
    } else if (probe.state === 'busy') {
      if (count >= 2 && status !== 'busy') set('busy');
    } else if (probe.state === 'ready') {
      if (count >= 3 && status !== 'idle' && status !== 'limited') {
        set('idle', status === 'busy' ? 'Turn ended early (interrupted?)' : undefined);
      }
    } else if (status === 'waiting' && count >= 2) {
      set('busy');
    }

    if (this.store.getAgent(agent).status !== 'idle') return;
    if (this.hasQueued(agent)) await this.flush(agent);
    else if (await this.relay.wakeForPending(agent)) this.options.onChange();
  }
}

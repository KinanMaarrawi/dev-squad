import { brokerRequest } from '../broker/server.js';
import { executePlaybook } from '../shared/playbooks.js';
import type {
  AgentId,
  DispatchTarget,
  RelayState,
  SessionSnapshot,
} from '../shared/protocol.js';

export interface CommandContext {
  socketPath: string;
  currentTarget: DispatchTarget;
  setTarget: (target: DispatchTarget) => void;
  dispatchPrompt: (target: DispatchTarget, text: string) => Promise<void>;
  focusPane?: (target: AgentId | 'cockpit') => boolean;
  requestQuit: () => Promise<void> | void;
}

export interface CommandOutcome {
  flash: string;
  quitting?: boolean;
}

export function parseInlineTarget(
  raw: string,
  fallbackTarget: DispatchTarget,
): { target: DispatchTarget; prompt: string; overridden: boolean } {
  const trimmed = raw.trim();
  const match = trimmed.match(/^@(both|all|claude|alpha|gemini|agy|omega)\b\s*(.*)$/i);
  if (!match) {
    return { target: fallbackTarget, prompt: trimmed, overridden: false };
  }
  const tag = match[1]!.toLowerCase();
  const rest = match[2]!.trim();
  let target: DispatchTarget = fallbackTarget;
  if (tag === 'both' || tag === 'all') target = 'both';
  else if (tag === 'claude' || tag === 'alpha') target = 'claude';
  else if (tag === 'gemini' || tag === 'agy' || tag === 'omega') target = 'gemini';

  return { target, prompt: rest, overridden: true };
}

export async function handleCockpitInput(
  rawInput: string,
  ctx: CommandContext,
): Promise<CommandOutcome> {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { flash: '' };
  }

  // Slash command handling
  if (trimmed.startsWith('/')) {
    const spaceIdx = trimmed.indexOf(' ');
    const cmd = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).toLowerCase();
    const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

    if (cmd === 'quit' || cmd === 'exit' || cmd === 'q') {
      await ctx.requestQuit();
      return { flash: 'Shutting down dev-squad session...', quitting: true };
    }

    if (cmd === 'help' || cmd === '?') {
      return {
        flash:
          'Playbooks: /split <goal> | /duel <topic> | /review [ref] | /baton · Controls: /conserve /pause /resume /hops <n> /board /radar /web /focus /quit',
      };
    }

    if (cmd === 'pause') {
      await brokerRequest(ctx.socketPath, 'POST', '/relay/config', {
        enabled: false,
      });
      return { flash: 'Auto-relay paused. Peer messages remain queued in inboxes.' };
    }

    if (cmd === 'resume') {
      const resp = await brokerRequest<{ relay: RelayState }>(
        ctx.socketPath,
        'POST',
        '/relay/config',
        { enabled: true, resetHops: true },
      );
      return {
        flash: `Auto-relay active (hops reset to 0/${resp.relay.maxHops}).`,
      };
    }

    if (cmd === 'conserve' || cmd === 'shield') {
      const snap = await brokerRequest<SessionSnapshot>(
        ctx.socketPath,
        'GET',
        '/snapshot',
      );
      const next =
        arg === 'on'
          ? true
          : arg === 'off'
            ? false
            : !snap.relay.conserveClaude;
      await brokerRequest(ctx.socketPath, 'POST', '/relay/config', {
        conserveClaude: next,
      });
      return {
        flash: next
          ? 'Quota-Shield ON: Claude stays asleep on peer chatter; wakes only on /review or @claude.'
          : 'Quota-Shield OFF: Full bidirectional auto-relay restored.',
      };
    }

    if (cmd === 'hops') {
      if (!arg || arg.toLowerCase() === 'reset') {
        const resp = await brokerRequest<{ relay: RelayState }>(
          ctx.socketPath,
          'POST',
          '/relay/config',
          { resetHops: true },
        );
        return {
          flash: `Relay hop counter reset to 0/${resp.relay.maxHops}.`,
        };
      }
      const n = Number(arg);
      if (!Number.isFinite(n) || n < 1 || n > 50) {
        return { flash: 'Usage: /hops <1-50> or /hops reset' };
      }
      const resp = await brokerRequest<{ relay: RelayState }>(
        ctx.socketPath,
        'POST',
        '/relay/config',
        { maxHops: Math.floor(n) },
      );
      return {
        flash: `Max auto-relay hops updated to ${resp.relay.maxHops}.`,
      };
    }

    if (cmd === 'split' || cmd === 'duel' || cmd === 'debate' || cmd === 'review' || cmd === 'baton' || cmd === 'handoff') {
      const normalized =
        cmd === 'debate' ? 'duel' : cmd === 'handoff' ? 'baton' : (cmd as 'split' | 'duel' | 'review' | 'baton');
      const res = await executePlaybook(
        {
          socketPath: ctx.socketPath,
          dispatchToAgent: ctx.dispatchPrompt,
        },
        normalized,
        arg,
      );
      return { flash: res.summary };
    }

    if (cmd === 'board') {
      if (!arg) {
        const snap = await brokerRequest<SessionSnapshot>(
          ctx.socketPath,
          'GET',
          '/snapshot',
        );
        return {
          flash: `Blackboard has ${snap.board.length} item(s). Add one with: /board Title :: Detail`,
        };
      }
      const parts = arg.split('::');
      const title = parts[0]!.trim();
      const detail = parts.slice(1).join('::').trim();
      await brokerRequest(ctx.socketPath, 'POST', '/board', {
        author: 'user',
        kind: 'task',
        title,
        detail,
        status: 'open',
      });
      return { flash: `Added to Squad Blackboard: "${title}"` };
    }

    if (cmd === 'radar') {
      const resp = await brokerRequest<{
        radar: { claimConflicts: string[]; undeclaredEdits: string[]; diffStat: { summaryLine: string } };
      }>(ctx.socketPath, 'GET', '/radar');
      const r = resp.radar;
      if (r.claimConflicts.length > 0) {
        return {
          flash: `COLLISION ALERT: overlapping claims on ${r.claimConflicts.join(', ')}`,
        };
      }
      return {
        flash: `Radar scanned: ${r.diffStat.summaryLine} (${r.undeclaredEdits.length} unclaimed dirty)`,
      };
    }

    if (cmd === 'web') {
      const snap = await brokerRequest<SessionSnapshot>(
        ctx.socketPath,
        'GET',
        '/snapshot',
      );
      return {
        flash: snap.webUrl
          ? `Flight Deck Web Mission Control live at ${snap.webUrl}`
          : 'Web Mission Control disabled (launch dev-squad with --web or default).',
      };
    }

    if (cmd === 'focus') {
      const targetArg = arg.toLowerCase();
      const pane: AgentId | 'cockpit' =
        targetArg === 'claude' || targetArg === 'left' || targetArg === 'alpha'
          ? 'claude'
          : targetArg === 'gemini' || targetArg === 'agy' || targetArg === 'right' || targetArg === 'omega'
            ? 'gemini'
            : 'cockpit';
      const ok = ctx.focusPane ? ctx.focusPane(pane) : false;
      return {
        flash: ok ? `Focused ${pane} pane.` : `Pane focus unavailable for ${pane}.`,
      };
    }

    if (cmd === 'status') {
      const snap = await brokerRequest<SessionSnapshot>(
        ctx.socketPath,
        'GET',
        '/snapshot?radar=1',
      );
      const c = snap.agents.claude;
      const g = snap.agents.gemini;
      return {
        flash: `Claude=${c.status} (${c.claimedFiles.length} claims) · Gemini=${g.status} (${g.claimedFiles.length} claims) · Hops=${snap.relay.hopCount}/${snap.relay.maxHops}`,
      };
    }

    return {
      flash: `Unknown command "/${cmd}". Type /help for available commands.`,
    };
  }

  // Inline @target switching or direct dispatch
  const parsed = parseInlineTarget(trimmed, ctx.currentTarget);
  if (parsed.overridden && !parsed.prompt) {
    ctx.setTarget(parsed.target);
    return { flash: `Active target switched to @${parsed.target}` };
  }

  const promptText = parsed.prompt;
  const target = parsed.target;

  await brokerRequest(ctx.socketPath, 'POST', '/messages/user', {
    target,
    text: promptText,
    resetHops: true,
  });

  await ctx.dispatchPrompt(target, promptText);

  return {
    flash: `Dispatched to @${target} (relay hops reset to 0).`,
  };
}

import { brokerRequest } from '../broker/server.js';
import { openLocalLauncher } from '../cli/doctor.js';
import { COMMANDS } from '../shared/commands.js';
import { executePlaybook } from '../shared/playbooks.js';
import { findUnfinishedWork } from '../shared/session-end.js';
import type {
  AgentId,
  DispatchResult,
  DispatchTarget,
  RelayState,
  SessionSnapshot,
  WakeResult,
} from '../shared/protocol.js';

export interface CommandContext {
  socketPath: string;
  currentTarget: DispatchTarget;
  setTarget: (target: DispatchTarget) => void;
  dispatchPrompt: (target: DispatchTarget, text: string) => Promise<DispatchResult>;
  focusPane?: (target: AgentId | 'cockpit') => boolean;
  openBrowser?: (launcherPath: string) => boolean;
  requestQuit: () => Promise<void> | void;
  /** Disconnects the terminal and leaves the session running. */
  detach?: () => boolean;
}

export interface ReaderPayload {
  title: string;
  subtitle: string;
  body: string;
}

export interface CommandOutcome {
  flash: string;
  quitting?: boolean;
  openReader?: ReaderPayload;
}

export function parseInlineTarget(
  raw: string,
  fallbackTarget: DispatchTarget,
): { target: DispatchTarget; prompt: string; overridden: boolean } {
  const trimmed = raw.trim();
  const match = trimmed.match(/^@(both|all|claude|alpha|gemini|agy|omega)\b\s*([\s\S]*)$/i);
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
    const spaceIdx = trimmed.search(/\s/);
    const cmd = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).toLowerCase();
    const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

    if (cmd === 'exit' || cmd === 'quit' || cmd === 'q') {
      if (arg && arg.toLowerCase() !== 'now') {
        return { flash: 'Usage: /exit, or /exit now to skip the unfinished-work check' };
      }
      // "/exit now" must work even when the broker does not answer.
      if (!arg) {
        const snap = await brokerRequest<SessionSnapshot>(ctx.socketPath, 'GET', '/snapshot').catch(
          () => null,
        );
        if (!snap) {
          return { flash: 'Could not check for unfinished work · /exit now ends the session anyway' };
        }
        const blockers = findUnfinishedWork(snap);
        if (blockers.length > 0) {
          return {
            flash: `${blockers.join(', ')} · /exit now ends anyway · /detach keeps it running`,
          };
        }
      }
      await ctx.requestQuit();
      return { flash: 'Ending the session...', quitting: true };
    }

    if (cmd === 'detach') {
      return {
        flash: ctx.detach?.()
          ? 'Detached · run `dev-squad attach` to return'
          : 'Could not detach this terminal',
      };
    }

    if (cmd === 'help' || cmd === '?') {
      const helpLines = COMMANDS.filter((c) => c.surfaces.includes('cockpit')).map((c) => {
        const aliasNote = c.aliases.length > 0 ? ` (aliases: ${c.aliases.map((a) => `/${a}`).join(', ')})` : '';
        return `/${c.name}${c.args ? ` ${c.args}` : ''} — ${c.description}${aliasNote}`;
      });
      return {
        flash:
          'Playbooks: /split <goal> | /duel <topic> | /review [ref] | /baton · Controls: /queue /msg [#] /board [#|Title::Detail] /idle /conserve /pause /resume /hops /web /focus /detach /exit',
        openReader: {
          title: 'Squad Cockpit Command Reference',
          subtitle: 'Tab autocompletes /commands · Ctrl+Backspace deletes words',
          body: [
            '### Slash Commands',
            ...helpLines,
            '',
            '### Inline Routing & Editor Shortcuts',
            '@both <prompt> / @claude <prompt> / @gemini <prompt> — Route prompt (omit prompt to switch active target)',
            'Tab — Complete /command prefix or cycle @both → @claude → @gemini',
            'Ctrl+J / Alt+Enter / Shift+Enter — Line break (Shift+Enter needs terminal support: see `dev-squad doctor`)',
            'Up / Down — Move between lines, then through history',
            'Ctrl+Backspace / Alt+Backspace / Ctrl+W — Delete previous word',
            'Ctrl+Delete / Alt+D — Delete next word',
            'Ctrl+Left / Ctrl+Right — Move cursor by word',
            'PageUp / PageDown — Scroll feed or open Reader',
          ].join('\n'),
        },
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

    if (cmd === 'idle' || cmd === 'reset') {
      const lower = arg.toLowerCase();
      const targets: AgentId[] =
        lower === 'claude' || lower === 'alpha' || lower === '@claude'
          ? ['claude']
          : lower === 'gemini' || lower === 'agy' || lower === 'omega' || lower === '@gemini'
            ? ['gemini']
            : !lower || lower === 'both' || lower === 'all' || lower === '@both'
              ? ['claude', 'gemini']
              : [];
      if (targets.length === 0) {
        return { flash: 'Usage: /idle [claude|gemini|both]' };
      }
      for (const slot of targets) {
        await brokerRequest(ctx.socketPath, 'POST', '/agents/status', {
          agent: slot,
          status: 'idle',
        });
      }
      return {
        flash: `Marked ${targets.join(' & ')} IDLE (any queued prompts for idle slots will now dispatch).`,
      };
    }

    if (cmd === 'queue') {
      const snap = await brokerRequest<SessionSnapshot>(
        ctx.socketPath,
        'GET',
        '/snapshot',
      );
      const queue = snap.queuedPrompts ?? [];
      if (!arg || arg.toLowerCase() === 'list') {
        if (queue.length === 0) {
          return { flash: 'Prompt queue is empty.' };
        }
        const body = queue
          .map(
            (q, i) =>
              `### #${i + 1} · @${q.agent} (${q.id})\nReason: ${q.reason} · Queued at ${new Date(q.createdAt).toTimeString().slice(0, 8)}\n\n${q.text}`,
          )
          .join('\n\n');
        return {
          flash: `${queue.length} queued prompt(s) — use /queue send <#> or /queue cancel <#>.`,
          openReader: {
            title: `Pending Prompt Queue (${queue.length})`,
            subtitle: 'Use /queue send <#> or /queue cancel <#>',
            body,
          },
        };
      }

      const parts = arg.split(/\s+/);
      const sub = parts[0]!.toLowerCase();
      const ref = parts[1] ?? '1';

      if (sub === 'cancel' && ref.toLowerCase() === 'all') {
        let count = 0;
        for (const q of queue) {
          const r = await brokerRequest<{ cancelled: boolean }>(
            ctx.socketPath,
            'POST',
            '/queue/cancel',
            { id: q.id },
          );
          if (r.cancelled) count++;
        }
        return { flash: `Cancelled ${count} queued prompt(s).` };
      }

      const idx = Number(ref.replace('#', '')) - 1;
      const item = queue.find((q) => q.id === ref) ?? queue[idx];
      if (!item) {
        return {
          flash: `No queued prompt matching "${ref}" (queued: ${queue.length}).`,
        };
      }

      if (sub === 'send') {
        const res = await brokerRequest<WakeResult>(
          ctx.socketPath,
          'POST',
          '/queue/send',
          { id: item.id },
        );
        if (!res.delivered) {
          return {
            flash:
              res.blocked === 'dialog'
                ? `Refused while @${item.agent} has an open dialog — answer it via /focus ${item.agent} first.`
                : `Send failed for @${item.agent}: ${res.reason ?? 'not delivered'}`,
          };
        }
        return { flash: `Sent queued prompt to @${item.agent} immediately.` };
      }

      if (sub === 'cancel') {
        const res = await brokerRequest<{ cancelled: boolean }>(
          ctx.socketPath,
          'POST',
          '/queue/cancel',
          { id: item.id },
        );
        return {
          flash: res.cancelled
            ? `Cancelled queued prompt for @${item.agent}.`
            : 'Queued prompt was already delivered or removed.',
        };
      }

      return { flash: 'Usage: /queue [send|cancel] [#|all]' };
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
      if (!arg || arg.toLowerCase() === 'list') {
        const snap = await brokerRequest<SessionSnapshot>(
          ctx.socketPath,
          'GET',
          '/snapshot',
        );
        if (snap.board.length === 0) {
          return {
            flash: 'Blackboard has 0 item(s). Add one with: /board Title :: Detail',
          };
        }
        const latest = snap.board[snap.board.length - 1]!;
        const allItemsDoc = snap.board
          .map(
            (item, idx) =>
              `### #${idx + 1} [${item.kind.toUpperCase()} · ${item.status}] ${item.title}\nAuthor: ${item.author}${item.owner ? ` · Owner: ${item.owner}` : ''}${
                item.files && item.files.length > 0 ? ` · Files: ${item.files.join(', ')}` : ''
              }\n\n${item.detail || '(no detail)'}`,
          )
          .join('\n\n');
        return {
          flash: `Blackboard (${snap.board.length}): #${snap.board.length} [${latest.kind}/${latest.status}] ${latest.title} (use /board <1-${snap.board.length}>)`,
          openReader: {
            title: `Shared Squad Blackboard (${snap.board.length} items)`,
            subtitle: 'Add items with /board Title :: Detail',
            body: allItemsDoc,
          },
        };
      }
      if (!arg.includes('::') && /^#?\d+$/.test(arg)) {
        const snap = await brokerRequest<SessionSnapshot>(
          ctx.socketPath,
          'GET',
          '/snapshot',
        );
        const idx = Number(arg.replace('#', '')) - 1;
        const item = snap.board[idx];
        if (!item) {
          return {
            flash: `No Blackboard item #${idx + 1} (total: ${snap.board.length}).`,
          };
        }
        const fullDoc = [
          `### [${item.kind.toUpperCase()}] ${item.title}`,
          `Status: ${item.status} · Author: ${item.author}${item.owner ? ` · Owner: ${item.owner}` : ''}`,
          `Updated: ${item.updatedAt}`,
          ...(item.files && item.files.length > 0
            ? [`Files: ${item.files.join(', ')}`]
            : []),
          '',
          item.detail || '(no detail)',
        ].join('\n');
        return {
          flash: `#${idx + 1} [${item.kind}/${item.status}] ${item.title}: ${
            item.detail ? item.detail.replace(/\s+/g, ' ') : '(no detail)'
          }`,
          openReader: {
            title: `Blackboard #${idx + 1}/${snap.board.length} · [${item.kind.toUpperCase()}] ${item.title}`,
            subtitle: `${item.status} · by ${item.author}`,
            body: fullDoc,
          },
        };
      }
      const parts = arg.split('::');
      const title = parts[0]!.trim();
      const detail = parts.slice(1).join('::').trim();
      if (!title) {
        return { flash: 'Usage: /board Title :: Detail' };
      }
      await brokerRequest(ctx.socketPath, 'POST', '/board', {
        author: 'user',
        kind: 'task',
        title,
        detail,
        status: 'open',
      });
      return { flash: `Added to Squad Blackboard: "${title}"` };
    }

    if (cmd === 'msg' || cmd === 'last') {
      const snap = await brokerRequest<SessionSnapshot>(
        ctx.socketPath,
        'GET',
        '/snapshot',
      );
      const msgs = snap.recentMessages;
      if (msgs.length === 0) {
        return { flash: 'No messages in squad feed yet.' };
      }
      const requested = arg ? Number(arg.replace('#', '')) : msgs.length;
      const idx =
        Number.isInteger(requested) && requested >= 1 && requested <= msgs.length
          ? requested - 1
          : msgs.length - 1;
      const m = msgs[idx]!;
      const bodyPreview = (m.body || m.summary).replace(/\s+/g, ' ');
      const fullDoc = [
        `### ${m.from.toUpperCase()} → ${m.to.toUpperCase()} [${m.kind}]`,
        `Summary: ${m.summary}`,
        `Time: ${m.ts} · Hop: ${m.hop}`,
        ...(m.filesChanged && m.filesChanged.length > 0
          ? [`Files Changed: ${m.filesChanged.join(', ')}`]
          : []),
        '',
        m.body || m.summary,
      ].join('\n');

      return {
        flash: `Msg #${idx + 1}/${msgs.length} [${m.from}→${m.to} ${m.kind}]: ${bodyPreview}`,
        openReader: {
          title: `Packet #${idx + 1}/${msgs.length} · ${m.from.toUpperCase()} → ${m.to.toUpperCase()} [${m.kind}]`,
          subtitle: m.summary,
          body: fullDoc,
        },
      };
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
      if (!snap.webUrl) {
        return {
          flash: 'Web Mission Control disabled (launch dev-squad without --no-web).',
        };
      }
      const login = await brokerRequest<{
        url: string;
        expiresAt: string;
        launcherPath: string;
      }>(ctx.socketPath, 'GET', '/web/login-url');
      const opener = ctx.openBrowser ?? openLocalLauncher;
      const opened = opener(login.launcherPath);
      return {
        flash: opened
          ? `Opened Flight Deck in browser · Fallback 5m sign-in link: ${login.url}`
          : `Flight Deck sign-in link (single-use, 5m): ${login.url}`,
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
      const qLen = snap.queuedPrompts?.length ?? 0;
      return {
        flash: `Claude=${c.status}${c.statusReason ? `(${c.statusReason})` : ''} (${c.claimedFiles.length} claims) · Gemini=${g.status}${g.statusReason ? `(${g.statusReason})` : ''} (${g.claimedFiles.length} claims) · Hops=${snap.relay.hopCount}/${snap.relay.maxHops}${qLen > 0 ? ` · Queued=${qLen}` : ''}`,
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

  const dispatchRes = await ctx.dispatchPrompt(target, promptText);
  if (dispatchRes && !dispatchRes.delivered) {
    return {
      flash:
        dispatchRes.blocked === 'dialog'
          ? `Blocked: @${target} has an open dialog in its pane — run /focus ${target} to answer.`
          : `Dispatch failed for @${target}: ${
              dispatchRes.reason ?? 'target pane unavailable'
            }`,
    };
  }

  if (dispatchRes && dispatchRes.queued && dispatchRes.queued.length > 0) {
    const why =
      dispatchRes.blocked === 'dialog'
        ? 'dialog open in pane'
        : 'currently busy';
    if (target === 'both' && dispatchRes.queued.length === 1) {
      const queuedAgent = dispatchRes.queued[0]!;
      const deliveredAgent = queuedAgent === 'claude' ? 'gemini' : 'claude';
      return {
        flash: `Dispatched to @${deliveredAgent}; queued for @${queuedAgent} (${why} · /queue send or /queue cancel).`,
      };
    }
    return {
      flash: `Queued for @${dispatchRes.queued.join(', @')} (${why} · /queue send or /queue cancel).`,
    };
  }

  return {
    flash: `Dispatched to @${target} (relay hops reset to 0).`,
  };
}

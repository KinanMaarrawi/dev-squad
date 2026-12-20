import readline from 'node:readline';
import { brokerRequest } from '../broker/server.js';
import type { PollStopResult } from '../broker/relay.js';
import { resolveActiveSession } from '../shared/paths.js';
import type {
  AgentId,
  PeerMessage,
  PeerMessageKind,
} from '../shared/protocol.js';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  amber: '\x1b[38;5;215m',
  cyan: '\x1b[38;5;80m',
  green: '\x1b[38;5;78m',
  yellow: '\x1b[38;5;221m',
  gray: '\x1b[38;5;245m',
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runSimulatedAgent(opts: {
  agent: AgentId;
  sessionId?: string;
  socketPath?: string;
  fastMode?: boolean;
}): Promise<void> {
  const { agent } = opts;
  const peer: AgentId = agent === 'claude' ? 'gemini' : 'claude';
  const accent = agent === 'claude' ? C.amber : C.cyan;
  const label = agent === 'claude' ? 'SIM-CORE (alpha)' : 'SIM-SURFACE (omega)';
  const beat = opts.fastMode || process.env.DEV_SQUAD_SIM_FAST === '1' ? 40 : 280;

  // Wait up to 3s for broker socket to appear
  let socketPath = opts.socketPath;
  for (let i = 0; i < 30 && !socketPath; i++) {
    const resolved = resolveActiveSession({
      sessionId: opts.sessionId,
      socketPath: opts.socketPath,
    });
    if (resolved) {
      socketPath = resolved.socketPath;
      break;
    }
    await sleep(100);
  }

  if (!socketPath) {
    console.error(`[${label}] Could not resolve active dev-squad broker socket.`);
    return;
  }

  await brokerRequest(socketPath, 'POST', '/agents/status', {
    agent,
    status: 'idle',
    lastSummary: `${label} initialized (zero-token simulator)`,
  });

  console.log(
    `${accent}${C.bold}╭──────────────────────────────────────────────────────────╮${C.reset}`,
  );
  console.log(
    `${accent}${C.bold}│  ◆ ${label.padEnd(54)}│${C.reset}`,
  );
  console.log(
    `${accent}${C.bold}│${C.reset}  Zero-Token Interactive Squad Simulator                  ${accent}${C.bold}│${C.reset}`,
  );
  console.log(
    `${accent}${C.bold}│${C.reset}  ${C.gray}Connected to real Broker, MCP Blackboard & Git Radar${C.reset}    ${accent}${C.bold}│${C.reset}`,
  );
  console.log(
    `${accent}${C.bold}╰──────────────────────────────────────────────────────────╯${C.reset}\n`,
  );

  let queue: string[] = [];
  let processing = false;

  const printPrompt = (): void => {
    process.stdout.write(`${accent}${C.bold}${agent}-sim ❯ ${C.reset}`);
  };

  const executeTurn = async (promptText: string): Promise<void> => {
    await brokerRequest(socketPath!, 'POST', '/agents/status', {
      agent,
      status: 'busy',
    });

    console.log(
      `\n${C.yellow}▶ Turn started:${C.reset} ${C.dim}${promptText.slice(0, 140)}${C.reset}`,
    );
    await sleep(beat);

    const isRelayWake =
      promptText.includes('peer_inbox()') ||
      promptText.includes('[dev-squad relay') ||
      promptText.includes('[dev-squad auto-relay');
    const isDuel = promptText.includes('/duel') || promptText.includes('ADVERSARIAL');
    const isReview = promptText.includes('/review') || promptText.includes('REVIEW MODE');
    const isBaton = promptText.includes('/baton') || promptText.includes('TAKEOVER');
    const isSplit = promptText.includes('/split');

    if (isRelayWake) {
      console.log(`  ${C.cyan}⚡ MCP tool:${C.reset} peer_inbox({ unreadOnly: true })`);
      const inbox = await brokerRequest<{ messages: PeerMessage[] }>(
        socketPath!,
        'POST',
        '/inbox',
        { agent, unreadOnly: true, markRead: true },
      );
      await sleep(beat);

      const latest = inbox.messages[inbox.messages.length - 1];
      if (latest) {
        console.log(
          `  ${C.green}✓ Received [${latest.kind}] from ${latest.from}:${C.reset} "${latest.summary}"`,
        );

        // Respond once on handoff or review_request so the user sees live bidirectional relay!
        if (latest.kind === 'handoff' || latest.kind === 'review_request' || latest.kind === 'question') {
          const replyKind: PeerMessageKind =
            latest.kind === 'review_request' ? 'review_result' : 'status';
          const replySummary =
            latest.kind === 'review_request'
              ? `Verified ${latest.from}'s proposal — LGTM with 1 boundary guard note`
              : `Integrated ${latest.from}'s contract and passing E2E checks`;

          console.log(`  ${C.cyan}⚡ MCP tool:${C.reset} squad_board({ action: "upsert", kind: "finding" })`);
          await brokerRequest(socketPath!, 'POST', '/board', {
            author: agent,
            kind: latest.kind === 'review_request' ? 'finding' : 'decision',
            title: `${label}: ${replySummary.slice(0, 56)}`,
            detail: `Cross-checked against live workspace radar in response to "${latest.summary}".`,
            status: 'agreed',
            owner: agent,
          });
          await sleep(beat);

          console.log(`  ${C.cyan}⚡ MCP tool:${C.reset} peer_send({ to: "${peer}", kind: "${replyKind}" })`);
          await brokerRequest(socketPath!, 'POST', '/messages/peer', {
            from: agent,
            to: peer,
            kind: replyKind,
            summary: replySummary,
            body: `Completed verification pass on "${latest.summary}". Zero scope conflicts on Git Radar.`,
          });
        }
      }
    } else if (isBaton) {
      console.log(`  ${C.cyan}⚡ MCP tool:${C.reset} squad_board({ action: "list" }) & git_radar()`);
      await brokerRequest(socketPath!, 'GET', '/radar');
      await sleep(beat);
      console.log(
        `  ${C.green}✓ Baton packet ingested!${C.reset} Continuing unified Core + Surface mission solo.`,
      );
      await brokerRequest(socketPath!, 'POST', '/board', {
        author: agent,
        kind: 'task',
        title: `${label} assumed unified baton ownership`,
        detail: 'Inherited peer claims and verified working tree diff cleanly.',
        status: 'done',
        owner: agent,
      });
    } else if (isDuel) {
      const thesis =
        agent === 'claude'
          ? 'Enforce single-writer atomic state transitions at the Unix-socket boundary'
          : 'Prioritize fail-open timeouts and live Git Collision Radar visibility for operators';
      console.log(`  ${C.cyan}⚡ MCP tool:${C.reset} squad_board({ action: "upsert", kind: "finding" })`);
      await brokerRequest(socketPath!, 'POST', '/board', {
        author: agent,
        kind: 'finding',
        title: `Duel Thesis (${agent}): ${thesis.slice(0, 48)}`,
        detail: thesis,
        status: 'open',
        owner: agent,
      });
      await sleep(beat);
      console.log(`  ${C.cyan}⚡ MCP tool:${C.reset} peer_send({ kind: "review_request" })`);
      await brokerRequest(socketPath!, 'POST', '/messages/peer', {
        from: agent,
        to: peer,
        kind: 'review_request',
        summary: `Duel Round 1 Thesis: ${thesis}`,
        body: `Challenge my architectural thesis: "${thesis}". Where could this break under load?`,
      });
    } else if (isReview) {
      console.log(`  ${C.cyan}⚡ MCP tool:${C.reset} git_radar()`);
      const radarResp = await brokerRequest<{
        radar: { diffStat: { summaryLine: string }; claimConflicts: string[] };
      }>(socketPath!, 'GET', '/radar');
      await sleep(beat);
      const summary = `Review complete (${radarResp.radar.diffStat.summaryLine}, ${radarResp.radar.claimConflicts.length} claim overlaps) — LGTM`;
      await brokerRequest(socketPath!, 'POST', '/messages/peer', {
        from: agent,
        to: peer,
        kind: 'review_result',
        summary,
        body: `Checked git status, diff stat, and file-claim boundaries. ${summary}.`,
      });
    } else {
      // Standard prompt or /split playbook
      const defaultScope =
        agent === 'claude'
          ? ['src/broker', 'src/shared/protocol.ts']
          : ['src/cockpit', 'src/web', 'tests/integration.test.ts'];

      console.log(
        `  ${C.cyan}⚡ MCP tool:${C.reset} claim_scope(${JSON.stringify(defaultScope)})`,
      );
      await brokerRequest(socketPath!, 'POST', '/agents/claim', {
        agent,
        files: defaultScope,
        note: isSplit ? 'Parallel /split scope ownership' : 'Active task scope',
      });
      await sleep(beat);

      if (agent === 'claude') {
        console.log(
          `  ${C.cyan}⚡ MCP tool:${C.reset} squad_board({ action: "upsert", kind: "contract" })`,
        );
        await brokerRequest(socketPath!, 'POST', '/board', {
          author: 'claude',
          kind: 'contract',
          title: `Shared Contract for: ${promptText.slice(0, 44)}`,
          detail: 'Pinned strict TypeScript types & Unix-socket JSON routes.',
          status: 'agreed',
          files: defaultScope,
          owner: 'both',
        });
        await sleep(beat);

        console.log(
          `  ${C.cyan}⚡ MCP tool:${C.reset} peer_send({ to: "gemini", kind: "handoff" })`,
        );
        await brokerRequest(socketPath!, 'POST', '/messages/peer', {
          from: 'claude',
          to: 'gemini',
          kind: 'handoff',
          summary: `Core contract ready for "${promptText.slice(0, 42)}"`,
          body: 'Published shared contract to Squad Blackboard and claimed Core scope. Ready for Surface wiring & E2E verification.',
          filesChanged: defaultScope,
        });
      } else {
        console.log(
          `  ${C.cyan}⚡ MCP tool:${C.reset} git_radar() & peer_status()`,
        );
        await brokerRequest(socketPath!, 'GET', '/radar');
      }
    }

    await sleep(beat);

    // Run authentic Stop-hook poll-stop cycle!
    const stopCheck = await brokerRequest<PollStopResult>(
      socketPath!,
      'POST',
      '/relay/poll-stop',
      { agent },
    );

    if (stopCheck.shouldContinue && stopCheck.prompt) {
      console.log(
        `  ${C.yellow}↻ Stop-hook auto-relay (${stopCheck.hop}/${stopCheck.maxHops}): continuing turn immediately!${C.reset}`,
      );
      queue.unshift(stopCheck.prompt);
      return;
    }

    console.log(`${C.green}✓ Turn complete (idle)${C.reset}\n`);
  };

  const drainQueue = async (): Promise<void> => {
    if (processing) return;
    processing = true;
    while (queue.length > 0) {
      const next = queue.shift()!;
      try {
        await executeTurn(next);
      } catch (err) {
        console.error(
          `[sim-error] ${err instanceof Error ? err.message : String(err)}`,
        );
        await brokerRequest(socketPath!, 'POST', '/agents/status', {
          agent,
          status: 'idle',
        }).catch(() => {});
      }
    }
    processing = false;
    printPrompt();
  };

  let bracketBuf = '';
  let inBracket = false;

  if (process.stdin.isTTY) {
    // Enable line reading while stripping ANSI bracketed-paste wrappers if present
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: false,
    });
    printPrompt();
    rl.on('line', (rawLine) => {
      const cleaned = rawLine
        .replace(/\x1b\[200~/g, '')
        .replace(/\x1b\[201~/g, '')
        .trim();
      if (!cleaned) {
        if (!processing) printPrompt();
        return;
      }
      if (inBracket) {
        bracketBuf += `\n${cleaned}`;
        if (rawLine.includes('\x1b[201~')) {
          inBracket = false;
          queue.push(bracketBuf.trim());
          bracketBuf = '';
          void drainQueue();
        }
        return;
      }
      queue.push(cleaned);
      void drainQueue();
    });

    await new Promise<void>((resolve) => {
      rl.on('close', () => resolve());
    });
  } else {
    const rl = readline.createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });
    rl.on('line', (rawLine) => {
      const cleaned = rawLine
        .replace(/\x1b\[200~/g, '')
        .replace(/\x1b\[201~/g, '')
        .trim();
      if (!cleaned) return;
      queue.push(cleaned);
      void drainQueue();
    });
    await new Promise<void>((resolve) => {
      rl.on('close', () => resolve());
    });
  }
}

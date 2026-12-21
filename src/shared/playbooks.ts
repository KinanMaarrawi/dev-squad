import { brokerRequest } from '../broker/server.js';
import { captureGitBatonSummary } from './git-radar.js';
import {
  type AgentId,
  type DispatchResult,
  type DispatchTarget,
  type SessionSnapshot,
} from './protocol.js';

export type PlaybookName = 'split' | 'duel' | 'review' | 'baton';

export interface PlaybookExecutionContext {
  socketPath: string;
  dispatchToAgent: (target: DispatchTarget, text: string) => Promise<DispatchResult>;
}

export interface PlaybookOutcome {
  ok: boolean;
  summary: string;
}

export async function executePlaybook(
  baseCtx: PlaybookExecutionContext,
  playbook: PlaybookName,
  rawArg: string,
): Promise<PlaybookOutcome> {
  const failures: string[] = [];
  const queued = new Set<AgentId>();
  const ctx: PlaybookExecutionContext = {
    ...baseCtx,
    dispatchToAgent: async (target, text) => {
      const result = await baseCtx.dispatchToAgent(target, text);
      if (result && !result.delivered) {
        failures.push(`@${target}: ${result.reason ?? 'not delivered'}`);
      }
      if (result) result.queued?.forEach((agent) => queued.add(agent));
      return result;
    },
  };
  const outcome = await runPlaybook(ctx, playbook, rawArg);
  if (failures.length === 0) {
    if (queued.size === 0) return outcome;
    const names = [...queued].map((agent) => `@${agent}`).join(' and ');
    return {
      ...outcome,
      summary: `${outcome.summary} Queued for ${names} until free (/queue to manage).`,
    };
  }
  return {
    ok: false,
    summary: `/${playbook} was not delivered to every agent (${failures.join('; ')})`,
  };
}

async function runPlaybook(
  ctx: PlaybookExecutionContext,
  playbook: PlaybookName,
  rawArg: string,
): Promise<PlaybookOutcome> {
  const snapshot = await brokerRequest<SessionSnapshot>(
    ctx.socketPath,
    'GET',
    '/snapshot?radar=1',
  );
  const leftName = snapshot.agents.claude.profile?.displayName ?? 'Claude';
  const rightName = snapshot.agents.gemini.profile?.displayName ?? 'Gemini';
  const arg = rawArg.trim();

  if (playbook === 'split') {
    const goal = arg || 'Inspect repository goals and propose a clean Core vs. Surface feature split';
    await brokerRequest(ctx.socketPath, 'POST', '/board', {
      author: 'user',
      kind: 'task',
      title: `Parallel Split: ${goal.slice(0, 72)}`,
      detail: `Parallel Core (${leftName}) + Surface/Verification (${rightName}) split for: ${goal}`,
      status: 'open',
      owner: 'both',
    });

    await brokerRequest(ctx.socketPath, 'POST', '/messages/system', {
      summary: `Playbook /split launched: ${goal.slice(0, 68)}`,
      body: `Dispatched parallel Core (${leftName}) + Surface (${rightName}) split with automatic scope-claim handshake.`,
    });

    const corePrompt = [
      `[PLAYBOOK /split — CORE & LOGIC ROLE (${leftName})]`,
      `Feature Goal: ${goal}`,
      '',
      'Execute in Build Mode:',
      '1. Inspect `git status` and relevant files.',
      '2. Call `claim_scope(files, note)` FIRST for your backend/core/domain modules so the Git Collision Radar tracks ownership.',
      '3. Post any shared TypeScript interfaces/schemas/API contracts to `squad_board(action: "upsert", kind: "contract", ...)` and notify your peer via `peer_send(kind: "handoff", ...)` right away.',
      '4. Implement your core scope and run unit verification.',
    ].join('\n');

    const surfacePrompt = [
      `[PLAYBOOK /split — SURFACE, WIRING & VERIFICATION ROLE (${rightName})]`,
      `Feature Goal: ${goal}`,
      '',
      'Execute in Build Mode:',
      '1. Inspect `git status`, `peer_status()`, and `squad_board(action: "list")`.',
      '2. Call `claim_scope(files, note)` FIRST for your UI/CLI/wiring/integration-test files (avoiding any files claimed by Core).',
      '3. Build surface/CLI/integration tests against Core’s shared contracts, and coordinate via `peer_send` when ready for E2E verification.',
    ].join('\n');

    await brokerRequest(ctx.socketPath, 'POST', '/messages/user', {
      target: 'both',
      text: `/split ${goal}`,
      resetHops: true,
    });
    await ctx.dispatchToAgent('claude', corePrompt);
    await ctx.dispatchToAgent('gemini', surfacePrompt);

    return {
      ok: true,
      summary: `Launched /split across ${leftName} (Core) and ${rightName} (Surface).`,
    };
  }

  if (playbook === 'duel') {
    const topic =
      arg ||
      'Audit this codebase for subtle race conditions, architectural bottlenecks, or edge-case bugs';

    await brokerRequest(ctx.socketPath, 'POST', '/board', {
      author: 'user',
      kind: 'decision',
      title: `Adversarial Duel: ${topic.slice(0, 68)}`,
      detail: `2-round independent thesis + adversarial peer critique between ${leftName} and ${rightName}.`,
      status: 'open',
      owner: 'both',
    });

    await brokerRequest(ctx.socketPath, 'POST', '/messages/system', {
      summary: `Playbook /duel started: ${topic.slice(0, 68)}`,
      body: `Both agents are formulating independent positions in Round 1, then cross-examining via auto-relay in Round 2.`,
    });

    const makeDuelPrompt = (selfName: string, peerName: string, lens: string): string =>
      [
        `[PLAYBOOK /duel — ADVERSARIAL ARCHITECTURAL DUEL (${selfName})]`,
        `Challenge: ${topic}`,
        `Your Analytical Lens: ${lens}`,
        '',
        ' Stay read-only (do NOT edit repo files during a duel):',
        '1. Independently investigate the codebase and formulate your concrete thesis with exact `file:line` evidence.',
        '2. Post your thesis on `squad_board(action: "upsert", kind: "finding", title, detail)`.',
        `3. Send your thesis to ${peerName} via \`peer_send(kind: "review_request", summary, body)\` challenging them to find flaws in your reasoning or synthesize a stronger consensus.`,
      ].join('\n');

    await brokerRequest(ctx.socketPath, 'POST', '/messages/user', {
      target: 'both',
      text: `/duel ${topic}`,
      resetHops: true,
    });

    await ctx.dispatchToAgent(
      'claude',
      makeDuelPrompt(
        leftName,
        rightName,
        'Systems invariants, state consistency, concurrency, failure modes, and algorithmic simplicity.',
      ),
    );
    await ctx.dispatchToAgent(
      'gemini',
      makeDuelPrompt(
        rightName,
        leftName,
        'Operator UX, boundary contracts, security/sandbox edge cases, observability, and E2E reliability.',
      ),
    );

    return {
      ok: true,
      summary: `Launched 2-round adversarial /duel between ${leftName} and ${rightName}.`,
    };
  }

  if (playbook === 'review') {
    // Allow optional "@claude", "@gemini", or git ref argument
    let reviewer: DispatchTarget = 'gemini';
    let refNote = arg;
    if (arg.startsWith('@claude')) {
      reviewer = 'claude';
      refNote = arg.slice('@claude'.length).trim();
    } else if (arg.startsWith('@gemini')) {
      reviewer = 'gemini';
      refNote = arg.slice('@gemini'.length).trim();
    } else if (arg.startsWith('@both')) {
      reviewer = 'both';
      refNote = arg.slice('@both'.length).trim();
    } else if (!snapshot.relay.conserveClaude) {
      // When Quota-Shield is off, default cross-review runs on both; when conserving Claude, Gemini leads review!
      reviewer = 'both';
    }

    const diffTarget = refNote ? `git diff ${refNote}` : 'git status and git diff';
    const reviewPrompt = [
      `[PLAYBOOK /review — STRICT READ-ONLY REVIEW MODE]`,
      `Target: Inspect actual changes directly via ${diffTarget} and call \`git_radar()\` + \`squad_board(action: "list")\`.`,
      '',
      'Rules:',
      '1. Stay STRICTLY read-only (do not edit files).',
      '2. Report ONLY concrete issues ranked by severity: `[bug]`, `[contract]`, `[security]`, or `[edge-case]` with exact `file:line` references. Skip style nitpicks.',
      '3. Record each concrete issue via `squad_board(action: "upsert", kind: "finding", ...)` and send your verdict (`LGTM` or ranked issues) to your peer via `peer_send(kind: "review_result", ...)`.',
    ].join('\n');

    await brokerRequest(ctx.socketPath, 'POST', '/messages/system', {
      summary: `Playbook /review dispatched to @${reviewer}`,
      body: `Read-only adversarial code review over ${diffTarget}.`,
    });

    await brokerRequest(ctx.socketPath, 'POST', '/messages/user', {
      target: reviewer,
      text: `/review ${arg}`.trim(),
      resetHops: true,
    });

    await ctx.dispatchToAgent(reviewer, reviewPrompt);

    return {
      ok: true,
      summary: `Dispatched read-only /review (${diffTarget}) to @${reviewer}.`,
    };
  }

  // playbook === 'baton' (Quota Rescue / Seamless Mid-Flight Handoff!)
  let fromAgent: AgentId = 'claude';
  let toAgent: AgentId = 'gemini';
  const lower = arg.toLowerCase();
  if (
    lower.includes('gemini->claude') ||
    lower.includes('agy->claude') ||
    /^@?claude$/.test(lower) ||
    lower.startsWith('@claude ')
  ) {
    fromAgent = 'gemini';
    toAgent = 'claude';
  }

  const fromProfile = snapshot.agents[fromAgent];
  const toProfile = snapshot.agents[toAgent];
  const fromDisplay = fromProfile.profile?.displayName ?? fromAgent;
  const toDisplay = toProfile.profile?.displayName ?? toAgent;

  const gitPacket = captureGitBatonSummary(snapshot.workspaceRoot);
  const openItems = snapshot.board.filter((b) => b.status !== 'done');
  const recentContext = snapshot.recentMessages
    .slice(-6)
    .map((m) => `- [${m.from} -> ${m.to}] (${m.kind}) ${m.summary}`)
    .join('\n');

  const batonDetail = [
    `## Baton Handoff: ${fromDisplay} (${fromAgent}) -> ${toDisplay} (${toAgent})`,
    arg ? `Operator Note: ${arg}` : 'Reason: Quota rescue / full-scope takeover.',
    `Previously claimed by ${fromDisplay}: ${
      fromProfile.claimedFiles.length > 0
        ? fromProfile.claimedFiles.join(', ')
        : '(none explicitly claimed)'
    }`,
    fromProfile.lastSummary ? `Last recorded summary: ${fromProfile.lastSummary}` : '',
    '',
    '### Open Blackboard Items',
    openItems.length > 0
      ? openItems.map((b) => `- [${b.kind}/${b.status}] ${b.title}: ${b.detail}`).join('\n')
      : '(none)',
    '',
    '### Recent Squad Feed',
    recentContext || '(no prior messages)',
    '',
    gitPacket,
  ]
    .filter(Boolean)
    .join('\n');

  // Transfer file claims + enable Quota-Shield automatically if handing off away from Claude
  const mergedClaims = [
    ...new Set([...toProfile.claimedFiles, ...fromProfile.claimedFiles]),
  ];
  await brokerRequest(ctx.socketPath, 'POST', '/agents/claim', {
    agent: fromAgent,
    files: [],
    note: `Baton passed to ${toDisplay}`,
  });
  if (mergedClaims.length > 0) {
    await brokerRequest(ctx.socketPath, 'POST', '/agents/claim', {
      agent: toAgent,
      files: mergedClaims,
      note: `Full baton ownership (inherited from ${fromDisplay})`,
    });
  }

  if (fromAgent === 'claude') {
    await brokerRequest(ctx.socketPath, 'POST', '/relay/config', {
      conserveClaude: true,
      resetHops: true,
      // The takeover prompt below wakes the new owner; do not wake it twice.
      wakePending: false,
    });
  }

  const boardResp = await brokerRequest<{ item: { id: string } }>(
    ctx.socketPath,
    'POST',
    '/board',
    {
      author: 'system',
      kind: 'baton',
      title: `Baton Passed: ${fromDisplay} -> ${toDisplay}`,
      detail: batonDetail,
      status: 'open',
      owner: toAgent,
      files: mergedClaims,
    },
  );

  await brokerRequest(ctx.socketPath, 'POST', '/messages/system', {
    summary: `Baton passed: ${fromDisplay} -> ${toDisplay} (claims transferred${
      fromAgent === 'claude' ? ', Quota-Shield enabled' : ''
    })`,
    body: batonDetail,
    to: toAgent,
  });

  const takeoverPrompt = [
    `[PLAYBOOK /baton — FULL MISSION TAKEOVER (${fromDisplay} -> ${toDisplay})]`,
    `${fromDisplay} has stepped back (quota conservation / handoff). You now own BOTH Core and Surface scopes to carry this task across the finish line.`,
    `A full Baton Packet (${boardResp.item.id}) with live git status, diff stats, transferred file claims, and open Blackboard items has been posted.`,
    '',
    'Next Steps:',
    `1. Call \`squad_board(action: "list")\` and \`git_radar()\` to inspect Baton Packet ${boardResp.item.id} and any partial edits left in the working tree.`,
    '2. Verify existing uncommitted edits carefully before building on top of them.',
    '3. Complete implementation + full verification (typecheck/tests) solo.',
  ].join('\n');

  await ctx.dispatchToAgent(toAgent, takeoverPrompt);

  return {
    ok: true,
    summary: `Baton passed from ${fromDisplay} to ${toDisplay}! Claims transferred${
      fromAgent === 'claude' ? ' & Quota-Shield activated' : ''
    }.`,
  };
}

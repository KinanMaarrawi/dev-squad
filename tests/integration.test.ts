import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { brokerRequest } from '../src/broker/server.js';
import { launchSquadSession } from '../src/cli/bootstrap.js';
import { runDoctor } from '../src/cli/doctor.js';
import { runCli } from '../src/cli/index.js';
import {
  installGlobalDevSquad,
  uninstallGlobalDevSquad,
} from '../src/cli/installer.js';
import {
  applyRawKeystrokeChunk,
  createInitialEditorState,
  deleteWordBackward,
} from '../src/cockpit/app.js';
import { handleCockpitInput } from '../src/cockpit/commands.js';
import {
  renderCockpitFrame,
  sanitizeInlineText,
  stripAnsi,
  truncateVisible,
  visibleLength,
  wrapHighlightedText,
} from '../src/cockpit/render.js';
import { getSessionDir } from '../src/shared/paths.js';
import type { SessionSnapshot } from '../src/shared/protocol.js';
import { renderMissionControlHtml } from '../src/web/mission-control.js';
import { TmuxController, buildTmuxEnv } from '../src/tmux/controller.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('dev-squad E2E integration: isolated tmux -L 3-pane workspace, Web Flight Deck, playbooks & installer', () => {
  let tmpRoot: string;
  let targetRepo: string;
  let tmuxSocketName: string;
  let origStateDir: string | undefined;
  let origRuntimeDir: string | undefined;
  let origFastSim: string | undefined;

  before(() => {
    // Prefer /tmp over macOS's long /var/folders/.../T so Unix & tmux sockets stay << 104 bytes.
    const tmpBase = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
    tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'dsq-e2e-'));
    targetRepo = path.join(tmpRoot, 'sample-repo');
    fs.mkdirSync(targetRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: targetRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(targetRepo, 'index.ts'), 'export const hello = "world";\n');
    execFileSync('git', ['add', 'index.ts'], { cwd: targetRepo, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
      { cwd: targetRepo, stdio: 'ignore' },
    );

    tmuxSocketName = `dsq-test-${crypto.randomBytes(3).toString('hex')}`;
    origStateDir = process.env.DEV_SQUAD_STATE_DIR;
    origRuntimeDir = process.env.DEV_SQUAD_RUNTIME_DIR;
    origFastSim = process.env.DEV_SQUAD_SIM_FAST;
    process.env.DEV_SQUAD_STATE_DIR = path.join(tmpRoot, 'state');
    process.env.DEV_SQUAD_RUNTIME_DIR = path.join(tmpRoot, 'rt');
    process.env.DEV_SQUAD_SIM_FAST = '1';
  });

  after(() => {
    const cleanup = new TmuxController('cleanup', tmuxSocketName);
    cleanup.killServerIfIsolated();

    if (origStateDir === undefined) delete process.env.DEV_SQUAD_STATE_DIR;
    else process.env.DEV_SQUAD_STATE_DIR = origStateDir;
    if (origRuntimeDir === undefined) delete process.env.DEV_SQUAD_RUNTIME_DIR;
    else process.env.DEV_SQUAD_RUNTIME_DIR = origRuntimeDir;
    if (origFastSim === undefined) delete process.env.DEV_SQUAD_SIM_FAST;
    else process.env.DEV_SQUAD_SIM_FAST = origFastSim;

    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('launches a 3-pane demo session in isolated tmux, relays peer handoffs, serves Web Flight Deck, executes /baton, and writes zero files to target repo', async () => {
    const launched = await launchSquadSession({
      workspaceRoot: targetRepo,
      lineup: 'demo',
      maxHops: 4,
      conserveClaude: false,
      enableWeb: true,
      attach: false,
      tmuxSocketName,
    });

    const tmux = new TmuxController(launched.tmuxSessionName, tmuxSocketName);
    assert.equal(tmux.hasSession(), true, 'Expected isolated tmux session to be running');
    assert.ok(launched.webUrl?.startsWith('http://127.0.0.1:'), 'Expected live Web Mission Control URL');

    try {
      // Wait for both simulated agents in top-left & top-right panes to register idle
      let snap = await brokerRequest<SessionSnapshot>(
        launched.socketPath,
        'GET',
        '/snapshot',
      );
      for (let i = 0; i < 40; i++) {
        if (
          snap.agents.claude.status === 'idle' &&
          snap.agents.gemini.status === 'idle'
        ) {
          break;
        }
        await sleep(100);
        snap = await brokerRequest<SessionSnapshot>(
          launched.socketPath,
          'GET',
          '/snapshot',
        );
      }
      assert.equal(snap.agents.claude.status, 'idle');
      assert.equal(snap.agents.gemini.status, 'idle');

      // 1. Verify Web Flight Deck enforces single-use ticket login & rejects unauthenticated access (401)
      const unauthGet = await fetch(launched.webUrl!);
      assert.equal(unauthGet.status, 401, 'Expected unauthenticated GET / to return 401');
      const unauthPost = await fetch(`${launched.webUrl}/playbook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playbook: 'split', arg: 'Should be blocked' }),
      });
      assert.equal(unauthPost.status, 401, 'Expected unauthenticated POST /playbook to return 401');

      // Mint single-use sign-in link via Unix socket (`/web` / `dev-squad web` path)
      const loginInfo = await brokerRequest<{
        url: string;
        expiresAt: string;
        launcherPath: string;
      }>(launched.socketPath, 'GET', '/web/login-url');
      assert.ok(loginInfo.url.includes('/login?ticket='));
      assert.equal(fs.existsSync(loginInfo.launcherPath), true);
      assert.equal(
        fs.statSync(loginInfo.launcherPath).mode & 0o777,
        0o600,
        'Expected browser launcher HTML file to be chmod 0600',
      );

      const loginRes = await fetch(loginInfo.url);
      assert.equal(loginRes.status, 200);
      const rawCookie =
        loginRes.headers.getSetCookie?.()[0] ??
        loginRes.headers.get('set-cookie') ??
        '';
      const sessionCookie = rawCookie.split(';')[0] ?? '';
      assert.ok(sessionCookie.startsWith('dev_squad_'), 'Expected session cookie from /login');

      // Reusing the same single-use ticket must return 401
      const replayRes = await fetch(loginInfo.url);
      assert.equal(replayRes.status, 401, 'Expected single-use ticket replay to return 401');

      const webRes = await fetch(launched.webUrl!, {
        headers: { Cookie: sessionCookie },
      });
      assert.equal(webRes.status, 200);
      assert.equal(
        webRes.headers.get('x-content-type-options'),
        'nosniff',
        'Expected X-Content-Type-Options: nosniff on Flight Deck HTML',
      );
      assert.equal(
        webRes.headers.get('referrer-policy'),
        'no-referrer',
        'Expected Referrer-Policy: no-referrer on Flight Deck HTML',
      );
      const html = await webRes.text();
      assert.ok(html.includes('DEV-SQUAD // FLIGHT DECK'));
      assert.ok(html.includes('Git Territory &amp; Collision Radar'));

      // 2. Trigger /split playbook via authenticated Web API -> dispatches to real tmux panes -> sim-core claims scope, posts contract, sends peer handoff -> auto-wakes sim-surface!
      const pbRes = await fetch(`${launched.webUrl}/playbook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({ playbook: 'split', arg: 'Build Realtime Telemetry' }),
      });
      assert.equal(pbRes.status, 200);

      // Wait for simulated multi-agent round-trip to complete
      for (let i = 0; i < 50; i++) {
        await sleep(120);
        snap = await brokerRequest<SessionSnapshot>(
          launched.socketPath,
          'GET',
          '/snapshot?radar=1',
        );
        const hasHandoff = snap.recentMessages.some(
          (m) => m.from === 'claude' && m.kind === 'handoff',
        );
        const hasPeerReply = snap.recentMessages.some(
          (m) => m.from === 'gemini' && (m.kind === 'status' || m.kind === 'review_result'),
        );
        const bothIdle =
          snap.agents.claude.status === 'idle' &&
          snap.agents.gemini.status === 'idle';
        if (hasHandoff && hasPeerReply && bothIdle) {
          break;
        }
      }

      assert.ok(
        snap.agents.claude.claimedFiles.includes('src/broker'),
        'Expected Sim-Core to claim src/broker',
      );
      assert.ok(
        snap.board.some((b) => b.kind === 'contract'),
        'Expected shared contract posted to Squad Blackboard',
      );
      assert.ok(
        snap.recentMessages.some((m) => m.from === 'claude' && m.kind === 'handoff'),
        'Expected peer handoff from Sim-Core to Sim-Surface',
      );
      assert.ok(
        snap.recentMessages.some((m) => m.from === 'gemini' && m.kind === 'status'),
        'Expected auto-relay reply from Sim-Surface back to Sim-Core',
      );

      // 3. Test ANSI Cockpit renderer & /baton Quota-Rescue command
      const rendered = renderCockpitFrame({
        snapshot: snap,
        target: 'both',
        inputBuffer: '/baton',
        cursorIndex: 6,
        scrollOffset: 0,
        cols: 120,
        rows: 16,
      });
      const plainFrame = stripAnsi(rendered.ansi);
      assert.ok(plainFrame.includes('DEV-SQUAD'));
      assert.ok(plainFrame.includes('SQUAD BLACKBOARD'));
      assert.ok(plainFrame.includes('GIT COLLISION RADAR'));

      const batonOut = await handleCockpitInput('/baton Quota limit reached on Claude', {
        socketPath: launched.socketPath,
        currentTarget: 'both',
        setTarget: () => {},
        dispatchPrompt: async () => {},
        requestQuit: () => {},
      });
      assert.ok(batonOut.flash.includes('Baton passed'));

      // Exercise /pause, /resume, /hops, /board, /radar, /duel, /review, and @gemini target switch
      let trackedTarget: 'both' | 'claude' | 'gemini' = 'both';
      const dispatchedCalls: Array<{ target: string; text: string }> = [];
      const cmdCtx = {
        socketPath: launched.socketPath,
        get currentTarget() {
          return trackedTarget;
        },
        setTarget: (t: 'both' | 'claude' | 'gemini') => {
          trackedTarget = t;
        },
        dispatchPrompt: async (target: string, text: string) => {
          dispatchedCalls.push({ target, text });
        },
        requestQuit: () => {},
      };

      await handleCockpitInput('/pause', cmdCtx);
      assert.equal(
        (await brokerRequest<SessionSnapshot>(launched.socketPath, 'GET', '/snapshot')).relay.enabled,
        false,
      );

      await handleCockpitInput('/hops 6', cmdCtx);
      await handleCockpitInput('/resume', cmdCtx);
      const resumedSnap = await brokerRequest<SessionSnapshot>(
        launched.socketPath,
        'GET',
        '/snapshot',
      );
      assert.equal(resumedSnap.relay.enabled, true);
      assert.equal(resumedSnap.relay.maxHops, 6);

      await handleCockpitInput('/board Auth Schema :: JWT + refresh rotation', cmdCtx);
      const badBoardOut = await handleCockpitInput('/board :: missing title', cmdCtx);
      assert.equal(badBoardOut.flash, 'Usage: /board Title :: Detail');
      const partialBothOut = await handleCockpitInput('Ship release', {
        ...cmdCtx,
        currentTarget: 'both',
        dispatchPrompt: async () => ({
          delivered: true,
          queued: ['gemini'],
          reason: 'waiting for its current turn to end',
        }),
      });
      assert.ok(
        partialBothOut.flash.includes('Dispatched to @claude; queued for @gemini'),
        `Expected partial @both flash, got: ${partialBothOut.flash}`,
      );
      const boardReaderOut = await handleCockpitInput('/board 1', cmdCtx);
      assert.ok(boardReaderOut.openReader?.title.includes('Blackboard #1'));
      const msgReaderOut = await handleCockpitInput('/msg 1', cmdCtx);
      assert.ok(msgReaderOut.openReader?.title.includes('Packet #1'));
      const webCmdOut = await handleCockpitInput('/web', {
        ...cmdCtx,
        openBrowser: () => false,
      });
      assert.ok(webCmdOut.flash.includes('/login?ticket='));

      const duelOut = await handleCockpitInput('/duel SQLite WAL vs Unix Socket state', cmdCtx);
      assert.ok(duelOut.flash.includes('/duel'));
      const revOut = await handleCockpitInput('/review @gemini', cmdCtx);
      assert.ok(revOut.flash.includes('/review'));
      await handleCockpitInput('@gemini', cmdCtx);
      assert.equal(trackedTarget, 'gemini');
      assert.ok(dispatchedCalls.length >= 3);

      const afterBaton = await brokerRequest<SessionSnapshot>(
        launched.socketPath,
        'GET',
        '/snapshot',
      );
      assert.equal(afterBaton.relay.conserveClaude, true);
      assert.deepEqual(afterBaton.agents.claude.claimedFiles, []);
      assert.ok(afterBaton.agents.gemini.claimedFiles.includes('src/broker'));
      assert.ok(afterBaton.board.some((b) => b.kind === 'baton'));

      // Test busy-agent prompt queueing + `/idle` unstick + automatic delivery into Sim-Core once idle!
      await brokerRequest(launched.socketPath, 'POST', '/agents/status', {
        agent: 'claude',
        status: 'busy',
      });
      const queuedDispatchRes = await fetch(`${launched.webUrl}/messages/user`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          target: 'claude',
          text: 'Queued follow-up while busy',
          dispatchWake: true,
        }),
      });
      assert.equal(queuedDispatchRes.status, 200);
      const queuedPayload = (await queuedDispatchRes.json()) as {
        delivery?: { delivered: boolean; queued?: string[] };
      };
      assert.deepEqual(queuedPayload.delivery?.queued, ['claude']);

      const queueListOut = await handleCockpitInput('/queue', cmdCtx);
      assert.ok(queueListOut.flash.includes('1 queued prompt'));
      assert.ok(queueListOut.openReader?.body.includes('Queued follow-up while busy'));

      const cancelOut = await handleCockpitInput('/queue cancel 1', cmdCtx);
      assert.ok(cancelOut.flash.includes('Cancelled queued prompt'));

      // Queue a second prompt while busy, then release via `/idle claude` and verify Sim-Core receives & executes it automatically!
      const autoFlushDispatch = await fetch(`${launched.webUrl}/messages/user`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          target: 'claude',
          text: 'Feature Goal: Queued Auto-Flush Telemetry',
          dispatchWake: true,
        }),
      });
      assert.equal(autoFlushDispatch.status, 200);
      const autoFlushBody = (await autoFlushDispatch.json()) as {
        delivery?: { queued?: string[] };
      };
      assert.deepEqual(autoFlushBody.delivery?.queued, ['claude']);

      const idleOut = await handleCockpitInput('/idle claude', cmdCtx);
      assert.ok(idleOut.flash.includes('Marked claude IDLE'));

      let sawQueuedContract = false;
      for (let i = 0; i < 40; i++) {
        await sleep(100);
        const pollSnap = await brokerRequest<SessionSnapshot>(
          launched.socketPath,
          'GET',
          '/snapshot',
        );
        if (
          pollSnap.board.some((b) =>
            b.title.includes('Queued Auto-Flush Telemetry'),
          )
        ) {
          sawQueuedContract = true;
          break;
        }
      }
      assert.equal(
        sawQueuedContract,
        true,
        'Expected queued prompt to auto-deliver into Sim-Core pane once idle and produce Blackboard contract',
      );

      // 4. Verify ZERO files were written into the target repository!
      const repoEntries = fs
        .readdirSync(targetRepo)
        .filter((name) => name !== '.git');
      assert.deepEqual(repoEntries, ['index.ts']);

      // 5. Verify Web HTTP hardening (Origin / Content-Type) and dead-pane 502 propagation
      const badOriginRes = await fetch(`${launched.webUrl}/messages/user`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ target: 'claude', text: 'csrf attempt', dispatchWake: true }),
      });
      assert.equal(badOriginRes.status, 403);

      const badContentTypeRes = await fetch(`${launched.webUrl}/messages/user`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({ target: 'claude', text: 'simple post', dispatchWake: true }),
      });
      assert.equal(badContentTypeRes.status, 415);

      // Kill the gemini pane and verify user dispatch to @both reports HTTP 502 with dead pane reason
      const panesData = JSON.parse(
        fs.readFileSync(path.join(getSessionDir(launched.sessionId), 'panes.json'), 'utf8'),
      ) as { claude: string; gemini: string; cockpit: string };
      execFileSync(
        'tmux',
        ['-L', tmuxSocketName, 'kill-pane', '-t', panesData.gemini],
        { env: buildTmuxEnv(tmuxSocketName), stdio: 'ignore' },
      );

      const deadPaneRes = await fetch(`${launched.webUrl}/messages/user`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          target: 'both',
          text: 'ping after gemini pane exited',
          dispatchWake: true,
        }),
      });
      assert.equal(deadPaneRes.status, 502);
      const deadPaneBody = (await deadPaneRes.json()) as { error?: string };
      assert.ok(
        deadPaneBody.error?.includes('gemini'),
        `Expected 502 error to name failed gemini pane, got: ${deadPaneBody.error}`,
      );
    } finally {
      tmux.killSession();
    }
  });

  it('rejects unknown CLI commands/flags, fails loudly on occupied --web-port, and stops sessions even if broker socket was unlinked', async () => {
    assert.equal(await runCli(['--version']), 0);
    assert.equal(await runCli(['stauts']), 1);
    assert.equal(await runCli(['--unknown-flag']), 1);
    assert.equal(await runCli(['--web-port', '99999']), 1);
    assert.equal(await runCli(['--web-port', '4545', '--no-web']), 1);
    assert.equal(await runCli(['--hops', '0']), 1);
    assert.equal(await runCli(['--lineup', 'nonexistent-cli']), 1);

    // Occupy a localhost port and verify launchSquadSession fails loudly on EADDRINUSE & cleans up tmux
    const blocker = net.createServer();
    const occupiedPort = await new Promise<number>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => {
        const addr = blocker.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const beforeSessions = spawnSync(
      'tmux',
      ['-L', tmuxSocketName, 'list-sessions', '-F', '#{session_name}'],
      { encoding: 'utf8', env: buildTmuxEnv(tmuxSocketName) },
    )
      .stdout?.trim()
      .split('\n')
      .filter(Boolean) ?? [];

    try {
      await assert.rejects(
        () =>
          launchSquadSession({
            workspaceRoot: targetRepo,
            lineup: 'demo',
            maxHops: 4,
            conserveClaude: false,
            enableWeb: true,
            webPort: occupiedPort,
            attach: false,
            tmuxSocketName,
          }),
        /EADDRINUSE|Failed starting dev-squad broker/,
      );
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }

    const afterFailedSessions = spawnSync(
      'tmux',
      ['-L', tmuxSocketName, 'list-sessions', '-F', '#{session_name}'],
      { encoding: 'utf8', env: buildTmuxEnv(tmuxSocketName) },
    )
      .stdout?.trim()
      .split('\n')
      .filter(Boolean) ?? [];
    assert.deepEqual(
      afterFailedSessions,
      beforeSessions,
      'Expected broken tmux session to be cleaned up on EADDRINUSE startup failure',
    );

    // Launch a real session, unlink its broker socket to simulate a crashed broker, and verify `dev-squad stop` still terminates tmux via session.json + panes.json!
    const stopRepo = path.join(tmpRoot, 'stop-repo');
    fs.mkdirSync(stopRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: stopRepo, stdio: 'ignore' });

    const launched = await launchSquadSession({
      workspaceRoot: stopRepo,
      lineup: 'demo',
      maxHops: 4,
      conserveClaude: false,
      enableWeb: false,
      attach: false,
      tmuxSocketName,
    });
    const tmux = new TmuxController(launched.tmuxSessionName, tmuxSocketName);
    assert.equal(tmux.hasSession(), true);

    // Simulate dead/unlinked broker socket while tmux session survives
    fs.unlinkSync(launched.socketPath);
    assert.equal(tmux.hasSession(), true);

    const prevCwd = process.cwd();
    try {
      process.chdir(stopRepo);
      const stopCode = await runCli(['stop']);
      assert.equal(stopCode, 0);
    } finally {
      process.chdir(prevCwd);
    }
    assert.equal(
      tmux.hasSession(),
      false,
      'Expected `dev-squad stop` to terminate surviving tmux session using recorded session.json/panes.json',
    );
  });

  it('ends a live session safely from Web Flight Deck (401, cross-origin 403, blockers guard, SSE ended, tmux & socket teardown) and via `dev-squad exit`', async () => {
    const exitRepo = path.join(tmpRoot, 'exit-repo');
    fs.mkdirSync(exitRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: exitRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(exitRepo, 'app.ts'), 'export const ok = true;\n');
    execFileSync('git', ['add', 'app.ts'], { cwd: exitRepo, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
      { cwd: exitRepo, stdio: 'ignore' },
    );

    const launched = await launchSquadSession({
      workspaceRoot: exitRepo,
      lineup: 'demo',
      maxHops: 4,
      conserveClaude: false,
      enableWeb: true,
      attach: false,
      tmuxSocketName,
    });

    const tmux = new TmuxController(launched.tmuxSessionName, tmuxSocketName);
    assert.equal(tmux.hasSession(), true);
    assert.ok(launched.webUrl?.startsWith('http://127.0.0.1:'));

    const sseAbort = new AbortController();
    try {
      // Wait for simulated agents to reach idle
      let snap = await brokerRequest<SessionSnapshot>(launched.socketPath, 'GET', '/snapshot');
      for (let i = 0; i < 40; i++) {
        if (snap.agents.claude.status === 'idle' && snap.agents.gemini.status === 'idle') break;
        await sleep(100);
        snap = await brokerRequest<SessionSnapshot>(launched.socketPath, 'GET', '/snapshot');
      }
      assert.equal(snap.agents.claude.status, 'idle');
      assert.equal(snap.agents.gemini.status, 'idle');

      // 1. Signed-out POST /session/end must return 401 and leave session alive
      const unauthEnd = await fetch(`${launched.webUrl}/session/end`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      });
      assert.equal(unauthEnd.status, 401);
      assert.equal(tmux.hasSession(), true);

      // Sign in via single-use ticket minted over Unix socket
      const loginInfo = await brokerRequest<{ url: string }>(
        launched.socketPath,
        'GET',
        '/web/login-url',
      );
      const loginRes = await fetch(loginInfo.url);
      assert.equal(loginRes.status, 200);
      const rawCookie =
        loginRes.headers.getSetCookie?.()[0] ??
        loginRes.headers.get('set-cookie') ??
        '';
      const sessionCookie = rawCookie.split(';')[0] ?? '';
      assert.ok(sessionCookie.startsWith('dev_squad_'));

      // 2. Cross-origin POST /session/end must return 403 and leave session alive
      const badOriginEnd = await fetch(`${launched.webUrl}/session/end`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ confirm: true }),
      });
      assert.equal(badOriginEnd.status, 403);
      assert.equal(tmux.hasSession(), true);

      // 3. Non-JSON Content-Type must return 415
      const badTypeEnd = await fetch(`${launched.webUrl}/session/end`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({ confirm: true }),
      });
      assert.equal(badTypeEnd.status, 415);
      assert.equal(tmux.hasSession(), true);

      // 4. Active work + queued prompt blocks unconfirmed exit (ending: false)
      await brokerRequest(launched.socketPath, 'POST', '/agents/status', {
        agent: 'claude',
        status: 'busy',
      });
      const queuedRes = await fetch(`${launched.webUrl}/messages/user`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          target: 'claude',
          text: 'Queued work before exit check',
          dispatchWake: true,
        }),
      });
      assert.equal(queuedRes.status, 200);

      const blockedEndRes = await fetch(`${launched.webUrl}/session/end`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({ confirm: false }),
      });
      assert.equal(blockedEndRes.status, 200);
      const blockedBody = (await blockedEndRes.json()) as {
        ending: boolean;
        blockers: string[];
      };
      assert.equal(blockedBody.ending, false);
      assert.ok(
        blockedBody.blockers.some((b) => b.includes('is working')),
        `Expected working blocker, got: ${JSON.stringify(blockedBody.blockers)}`,
      );
      assert.ok(
        blockedBody.blockers.some((b) => b.includes('1 prompt is queued')),
        `Expected queued-prompt blocker, got: ${JSON.stringify(blockedBody.blockers)}`,
      );
      assert.equal(tmux.hasSession(), true, 'Session must remain running when blockers prevent unconfirmed exit');
      assert.equal(fs.existsSync(launched.socketPath), true);

      // Cockpit /exit guard & /detach check against live broker state
      let quitCalled = false;
      let detachCalled = false;
      const cockpitExitBlocked = await handleCockpitInput('/exit', {
        socketPath: launched.socketPath,
        currentTarget: 'both',
        setTarget: () => {},
        dispatchPrompt: async () => {},
        requestQuit: () => {
          quitCalled = true;
        },
        detach: () => {
          detachCalled = true;
          return true;
        },
      });
      assert.equal(quitCalled, false);
      assert.ok(cockpitExitBlocked.flash.includes('/exit now'));
      assert.ok(cockpitExitBlocked.flash.includes('/detach'));

      const cockpitDetach = await handleCockpitInput('/detach', {
        socketPath: launched.socketPath,
        currentTarget: 'both',
        setTarget: () => {},
        dispatchPrompt: async () => {},
        requestQuit: () => {
          quitCalled = true;
        },
        detach: () => {
          detachCalled = true;
          return true;
        },
      });
      assert.equal(detachCalled, true);
      assert.equal(quitCalled, false);
      assert.ok(cockpitDetach.flash.includes('dev-squad attach'));

      // 5. Subscribe to SSE /events, confirm exit, verify `event: ended` + tmux gone + socket removed
      const sseRes = await fetch(`${launched.webUrl}/events`, {
        headers: { Cookie: sessionCookie },
        signal: sseAbort.signal,
      });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';

      // Read until initial snapshot arrives so we are actively subscribed before ending
      while (!sseBuffer.includes('event: snapshot')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        sseBuffer += decoder.decode(chunk.value, { stream: true });
      }
      assert.ok(sseBuffer.includes('event: snapshot'));

      const confirmEndRes = await fetch(`${launched.webUrl}/session/end`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({ confirm: true }),
      });
      assert.equal(confirmEndRes.status, 200);
      const confirmBody = (await confirmEndRes.json()) as {
        ending: boolean;
        blockers: string[];
      };
      assert.equal(confirmBody.ending, true);

      // Drain SSE stream to verify `event: ended` frame was flushed before teardown
      const abortTimer = setTimeout(() => sseAbort.abort(), 3000);
      try {
        while (!sseBuffer.includes('event: ended')) {
          const chunk = await reader.read().catch(() => ({ done: true, value: undefined }));
          if (chunk.done) break;
          sseBuffer += decoder.decode(chunk.value, { stream: true });
        }
      } finally {
        clearTimeout(abortTimer);
      }
      assert.ok(
        sseBuffer.includes('event: ended'),
        `Expected SSE stream to emit "event: ended", got tail: ${sseBuffer.slice(-200)}`,
      );

      // Wait for tmux session and Unix socket to be torn down cleanly
      let tornDown = false;
      for (let i = 0; i < 40; i++) {
        if (!tmux.hasSession() && !fs.existsSync(launched.socketPath)) {
          tornDown = true;
          break;
        }
        await sleep(100);
      }
      assert.equal(tmux.hasSession(), false, 'Expected tmux session to be gone after confirmed web exit');
      assert.equal(fs.existsSync(launched.socketPath), false, 'Expected broker Unix socket to be removed after confirmed web exit');
      assert.equal(tornDown, true);
    } finally {
      sseAbort.abort();
      if (tmux.hasSession()) tmux.killSession();
    }

    // 6. Verify `dev-squad exit` CLI alias cleanly stops an active session
    const cliLaunched = await launchSquadSession({
      workspaceRoot: exitRepo,
      lineup: 'demo',
      maxHops: 4,
      conserveClaude: false,
      enableWeb: false,
      attach: false,
      tmuxSocketName,
    });
    const cliTmux = new TmuxController(cliLaunched.tmuxSessionName, tmuxSocketName);
    assert.equal(cliTmux.hasSession(), true);

    const prevCwd = process.cwd();
    try {
      process.chdir(exitRepo);
      const exitCode = await runCli(['exit']);
      assert.equal(exitCode, 0);
    } finally {
      process.chdir(prevCwd);
    }
    assert.equal(cliTmux.hasSession(), false, 'Expected `dev-squad exit` to stop the active session');
    assert.equal(fs.existsSync(cliLaunched.socketPath), false);
  });

  it('sanitizes control characters, preserves emoji surrogate pairs, keeps Blackboard visible in compact panes, and escapes Web <title>', () => {
    assert.equal(sanitizeInlineText('Hello\nWorld\t\x1b[31mRed'), 'Hello World Red');
    const emojiTrunc = truncateVisible('Deploy 🚀🔥✨ now', 11);
    assert.equal(emojiTrunc.includes('\uFFFD'), false, 'Must never split surrogate pairs');
    assert.ok(visibleLength(emojiTrunc) <= 11);

    const now = new Date().toISOString();
    const snap: SessionSnapshot = {
      sessionId: 'sq-xss</title><script>alert(1)</script>',
      workspaceRoot: '/tmp/repo',
      tmuxSessionName: 'dev-squad-repo-1',
      createdAt: now,
      lineup: 'twin-agy',
      agents: {
        claude: {
          id: 'claude',
          status: 'idle',
          updatedAt: now,
          claimedFiles: ['src/broker'],
          profile: {
            id: 'claude',
            displayName: 'AGY-Core',
            engine: 'agy',
            roleTitle: 'Core',
            badge: 'ALPHA/AGY',
          },
        },
        gemini: {
          id: 'gemini',
          status: 'busy',
          updatedAt: now,
          claimedFiles: ['src/web'],
          profile: {
            id: 'gemini',
            displayName: 'AGY-Surface',
            engine: 'agy',
            roleTitle: 'Surface',
            badge: 'OMEGA/AGY',
          },
        },
      },
      relay: { enabled: true, hopCount: 1, maxHops: 4 },
      recentMessages: [
        {
          id: 'msg_1',
          ts: now,
          from: 'claude',
          to: 'gemini',
          kind: 'handoff',
          summary: 'Line1\nLine2\x1b[2J 🚀',
          body: 'Full details',
          hop: 1,
          wakeDispatched: true,
        },
      ],
      board: [
        {
          id: 'brd_1',
          ts: now,
          updatedAt: now,
          author: 'claude',
          kind: 'contract',
          title: 'Contract\nWithNewline',
          detail: 'x'.repeat(500),
          status: 'agreed',
        },
      ],
      radar: {
        scannedAt: now,
        isGitRepo: true,
        branch: 'main',
        dirtyFiles: [
          { path: 'a.ts', gitCode: ' M', claimedBy: ['claude'], state: 'claimed' },
          { path: 'b.ts', gitCode: ' M', claimedBy: ['gemini'], state: 'claimed' },
          { path: 'c.ts', gitCode: '??', claimedBy: [], state: 'unclaimed' },
          { path: 'd.ts', gitCode: '??', claimedBy: [], state: 'unclaimed' },
        ],
        claimConflicts: [],
        undeclaredEdits: ['c.ts', 'd.ts'],
        diffStat: {
          filesChanged: 4,
          insertions: 10,
          deletions: 2,
          summaryLine: '4 files changed',
        },
      },
    };

    // Compact 12-row Cockpit pane (bodyHeight = 7) with 4 dirty files must STILL show SQUAD BLACKBOARD!
    const compactFrame = renderCockpitFrame({
      snapshot: snap,
      target: 'both',
      inputBuffer: 'Hi 🚀',
      cursorIndex: 4,
      scrollOffset: 0,
      cols: 120,
      rows: 12,
    });
    const plain = stripAnsi(compactFrame.ansi);
    assert.ok(plain.includes('GIT COLLISION RADAR'));
    assert.ok(
      plain.includes('SQUAD BLACKBOARD (1)'),
      'Expected Blackboard to remain visible in compact 12-row Cockpit pane',
    );
    assert.ok(
      plain.includes('AGY-CORE→AGY-SURFACE'),
      'Expected Twin-AGY profile displayNames in feed route',
    );
    assert.equal(compactFrame.ansi.includes('\x1b[2J'), false);

    const webHtml = renderMissionControlHtml(snap);
    assert.equal(
      webHtml.includes('</title><script>'),
      false,
      'Expected Web <title> to HTML-escape sessionId',
    );
    assert.ok(webHtml.includes('&lt;/title&gt;&lt;script&gt;'));
    assert.ok(webHtml.includes('<meta name="referrer" content="no-referrer" />'));
    assert.ok(webHtml.includes('id="btn-end-session"'));
    assert.ok(webHtml.includes('<dialog id="confirm-dialog"'));
    assert.ok(webHtml.includes('id="ended-banner"'));
    assert.ok(webHtml.includes("addEventListener('ended'"));
    assert.ok(webHtml.includes('looksLikePathClient'));
    const scriptMatch = webHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1], 'Expected inline <script> block in Web Flight Deck');
    assert.doesNotThrow(
      () => new Function(scriptMatch[1]!),
      'Embedded Web Flight Deck <script> must parse cleanly as valid JavaScript',
    );

    // Verify waiting & limited agent statuses + /baton suggestion + multi-line wrapping + command highlighting + Ctrl+Backspace & Reader!
    snap.agents.claude.status = 'limited';
    snap.agents.claude.statusReason = 'Usage limit hit';
    snap.agents.gemini.status = 'waiting';
    snap.agents.gemini.statusReason = 'Tool approval';
    snap.queuedPrompts = [
      {
        id: 'q_test1',
        agent: 'gemini',
        text: 'Run full integration suite',
        createdAt: now,
        reason: 'waiting on dialog',
      },
    ];

    const longInput =
      '/split Build multi-line syntax-highlighted prompt composer in src/cockpit/render.ts and src/web/mission-control.ts';
    const wrappedFrame = renderCockpitFrame({
      snapshot: snap,
      target: 'both',
      inputBuffer: longInput,
      cursorIndex: Array.from(longInput).length,
      scrollOffset: 0,
      cols: 72,
      rows: 16,
    });
    const wrappedPlain = stripAnsi(wrappedFrame.ansi);
    assert.ok(wrappedPlain.includes('LIMITED'));
    assert.ok(wrappedPlain.includes('/baton'));
    assert.ok(wrappedPlain.includes('WAITING'));
    assert.ok(wrappedPlain.includes('QUEUE:1'));
    assert.ok(
      wrappedPlain.includes('↳'),
      'Expected long input to wrap across multiple visual rows with continuation marker',
    );

    // Unknown command highlights in underlined red (\x1b[4m\x1b[38;5;203m)
    const unknownTok = wrapHighlightedText('/stauts check', 60, 60, { inComposer: true });
    assert.ok(
      unknownTok.lines[0]?.ansi.includes('\x1b[4m\x1b[38;5;203m/stauts'),
      'Expected unknown slash command to render in underlined red',
    );
    const validTok = wrapHighlightedText('/review @claude src/cli/index.ts', 60, 60, {
      inComposer: true,
    });
    assert.ok(validTok.lines[0]?.ansi.includes('\x1b[38;5;86m/review'));
    assert.ok(validTok.lines[0]?.ansi.includes('\x1b[38;5;215m@claude'));
    assert.ok(validTok.lines[0]?.ansi.includes('\x1b[38;5;222msrc/cli/index.ts'));

    // Ctrl+Backspace (\x08, \x1b\x7f, \x1b[127;5u, \x1b[27;5;127~), Tab completion & Reader scrolling
    assert.deepEqual(deleteWordBackward('fix bug now', 11), {
      buffer: 'fix bug ',
      cursorIndex: 8,
    });
    const ed = createInitialEditorState(true);
    const submitted: string[] = [];
    applyRawKeystrokeChunk(ed, '/sp\t', {
      onSubmit: (s) => submitted.push(s),
      onQuit: () => {},
    });
    assert.equal(ed.inputBuffer, '/split ');

    // Type words and test all major terminal Ctrl+Backspace sequences + plain \x7f Backspace
    applyRawKeystrokeChunk(ed, 'alpha beta gamma delta!', {
      onSubmit: (s) => submitted.push(s),
      onQuit: () => {},
    });
    // Plain \x7f deletes only '!'
    applyRawKeystrokeChunk(ed, '\x7f', { onSubmit: () => {}, onQuit: () => {} });
    assert.equal(ed.inputBuffer, '/split alpha beta gamma delta');
    // \x08 (VTE / xterm / tmux Ctrl+Backspace) deletes 'delta'
    applyRawKeystrokeChunk(ed, '\x08', { onSubmit: () => {}, onQuit: () => {} });
    assert.equal(ed.inputBuffer, '/split alpha beta gamma ');
    // \x1b[127;5u (Kitty / Ghostty / WezTerm CSI-u Ctrl+Backspace) deletes 'gamma '
    applyRawKeystrokeChunk(ed, '\x1b[127;5u', { onSubmit: () => {}, onQuit: () => {} });
    assert.equal(ed.inputBuffer, '/split alpha beta ');
    // \x1b[27;5;127~ (xterm modifyOtherKeys Ctrl+Backspace) deletes 'beta '
    applyRawKeystrokeChunk(ed, '\x1b[27;5;127~', { onSubmit: () => {}, onQuit: () => {} });
    assert.equal(ed.inputBuffer, '/split alpha ');
    // \x1b\x7f (Alt+Backspace) deletes 'alpha '
    applyRawKeystrokeChunk(ed, '\x1b\x7f', { onSubmit: () => {}, onQuit: () => {} });
    assert.equal(ed.inputBuffer, '/split ');

    // Shift+Enter (\x1b[13;2u) and Ctrl+J (\x0a) insert explicit line breaks without submitting
    const multiSubmitted: string[] = [];
    const multiEd = createInitialEditorState(false);
    applyRawKeystrokeChunk(multiEd, 'Line one\x1b[13;2uLine two\nLine three', {
      onSubmit: (s) => multiSubmitted.push(s),
      onQuit: () => {},
    });
    assert.equal(multiSubmitted.length, 0, 'Modified Enter / Ctrl+J must not submit');
    assert.equal(multiEd.inputBuffer, 'Line one\nLine two\nLine three');
    const multiFrame = renderCockpitFrame({
      snapshot: snap,
      target: 'both',
      inputBuffer: multiEd.inputBuffer,
      cursorIndex: multiEd.cursorIndex,
      scrollOffset: 0,
      cols: 80,
      rows: 16,
    });
    const multiPlain = stripAnsi(multiFrame.ansi);
    assert.ok(multiPlain.includes('Line one'));
    assert.ok(multiPlain.includes('Line two'));
    assert.ok(multiPlain.includes('Line three'));

    // Verify Reader scroll clamping & wrapped multi-word inline backtick code never leaves orphaned backticks
    ed.reader = {
      title: 'Packet #1',
      subtitle: 'Handoff',
      body: [
        'Configured `HttpOnly; SameSite=Strict` cookie exchange across multiple wrapped words.',
        ...Array.from({ length: 29 }, (_, i) => `Line ${i + 2}: contract detail`),
      ].join('\n'),
      scrollTop: 0,
    };
    const readerFrame = renderCockpitFrame({
      snapshot: snap,
      target: ed.target,
      inputBuffer: ed.inputBuffer,
      cursorIndex: ed.cursorIndex,
      scrollOffset: 0,
      reader: ed.reader,
      cols: 48,
      rows: 12,
    });
    const readerPlain = stripAnsi(readerFrame.ansi);
    assert.ok(readerPlain.includes('◆ READER'));
    assert.equal(
      readerPlain.includes('`'),
      false,
      'Wrapped multi-word backtick code span must not leave orphaned backtick characters',
    );
    applyRawKeystrokeChunk(ed, '\x1b[6~', { onSubmit: () => {}, onQuit: () => {}, pageRows: 12 });
    assert.ok(ed.reader.scrollTop > 0, 'Expected PageDown to scroll Reader');
    // Pressing End jumps to bottom and renderCockpitFrame clamps scrollTop so Up scrolls immediately
    applyRawKeystrokeChunk(ed, '\x1b[F', { onSubmit: () => {}, onQuit: () => {}, pageRows: 12 });
    const bottomFrame = renderCockpitFrame({
      snapshot: snap,
      target: ed.target,
      inputBuffer: ed.inputBuffer,
      cursorIndex: ed.cursorIndex,
      scrollOffset: 0,
      reader: ed.reader,
      cols: 100,
      rows: 12,
    });
    assert.equal(bottomFrame.clampedReaderScrollTop, 21, 'Expected scrollTop clamped to exact maxScroll (30 - 9)');
    ed.reader.scrollTop = bottomFrame.clampedReaderScrollTop!;
    applyRawKeystrokeChunk(ed, '\x1b[A', { onSubmit: () => {}, onQuit: () => {}, pageRows: 12 });
    assert.equal(ed.reader.scrollTop, 20, 'Expected Up after End to scroll up immediately');
    applyRawKeystrokeChunk(ed, '\x1b', { onSubmit: () => {}, onQuit: () => {} });
    assert.equal(ed.reader, undefined, 'Expected Esc to close Reader');
    assert.equal(ed.inputBuffer, '/split ', 'Expected input buffer preserved after closing Reader');
  });

  it('installs global CLI wrapper & Antigravity plugin non-destructively and passes doctor checks', () => {
    const fakeHome = path.join(tmpRoot, 'fake-home');
    const preConfigDir = path.join(fakeHome, '.gemini', 'config');
    fs.mkdirSync(preConfigDir, { recursive: true });
    fs.writeFileSync(
      path.join(preConfigDir, 'config.json'),
      JSON.stringify(
        {
          theme: 'obsidian',
          plugins: {
            'existing-plugin': { enabled: true },
          },
        },
        null,
        2,
      ),
    );

    const res = installGlobalDevSquad({ homeDir: fakeHome });
    assert.equal(fs.existsSync(res.binWrapperPath), true);
    assert.equal(fs.existsSync(path.join(res.pluginDir, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(res.pluginDir, 'mcp_config.json')), true);
    assert.equal(fs.existsSync(path.join(res.pluginDir, 'hooks.json')), true);

    const merged = JSON.parse(
      fs.readFileSync(res.geminiConfigPath, 'utf8'),
    ) as {
      theme: string;
      plugins: Record<string, { enabled: boolean }>;
    };
    assert.equal(merged.theme, 'obsidian');
    assert.equal(merged.plugins['existing-plugin']?.enabled, true);
    assert.equal(merged.plugins['dev-squad']?.enabled, true);

    const doctor = runDoctor(fakeHome);
    assert.equal(doctor.ok, true);

    const wrapperStdout = execFileSync(res.binWrapperPath, ['--help'], {
      encoding: 'utf8',
    });
    assert.ok(
      wrapperStdout.includes('Flight Deck'),
      'Expected global bin wrapper to invoke runCli() and print help',
    );

    const unres = uninstallGlobalDevSquad({ homeDir: fakeHome });
    assert.equal(unres.removedWrapper, true);
    assert.equal(unres.removedPlugin, true);
    assert.equal(unres.updatedGeminiConfig, true);
    const afterUninstallCfg = JSON.parse(
      fs.readFileSync(res.geminiConfigPath, 'utf8'),
    ) as { plugins: Record<string, unknown> };
    assert.equal('dev-squad' in afterUninstallCfg.plugins, false);
    assert.equal('existing-plugin' in afterUninstallCfg.plugins, true);

    // Verify pathToFileURL handles `#` in directory paths and `--purge` refuses to delete `.git` checkouts
    const hashHome = path.join(tmpRoot, 'fake#home');
    const gitCloneInstallDir = path.join(hashHome, '.local', 'share', 'dev-squad');
    fs.mkdirSync(path.join(gitCloneInstallDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(gitCloneInstallDir, 'package.json'),
      JSON.stringify({ name: 'dev-squad' }),
    );
    const hashRes = installGlobalDevSquad({ homeDir: hashHome });
    const hashVersionOut = execFileSync(hashRes.binWrapperPath, ['--version'], {
      encoding: 'utf8',
    });
    assert.ok(hashVersionOut.includes('dev-squad v'));

    const purgeRes = uninstallGlobalDevSquad({
      homeDir: hashHome,
      purgeState: true,
    });
    assert.equal(
      fs.existsSync(path.join(gitCloneInstallDir, '.git')),
      true,
      'Expected uninstall --purge to preserve git repository checkout',
    );
    assert.ok(purgeRes.skippedDirs?.includes(gitCloneInstallDir));

    // Verify uninstall --purge with custom DEV_SQUAD_STATE_DIR removes only sessions/ and preserves unrelated files
    const sharedStateDir = path.join(tmpRoot, 'custom-shared-state');
    fs.mkdirSync(path.join(sharedStateDir, 'sessions', 'sq-dummy'), { recursive: true });
    fs.writeFileSync(
      path.join(sharedStateDir, 'sessions', 'sq-dummy', 'session.json'),
      '{}',
    );
    const unrelatedFile = path.join(sharedStateDir, 'notes.txt');
    fs.writeFileSync(unrelatedFile, 'do not delete user notes!\n');

    const prevStateEnv = process.env.DEV_SQUAD_STATE_DIR;
    const prevInstallEnv = process.env.DEV_SQUAD_INSTALL_DIR;
    const prevHomeEnv = process.env.HOME;
    try {
      process.env.DEV_SQUAD_STATE_DIR = sharedStateDir;
      process.env.DEV_SQUAD_INSTALL_DIR = gitCloneInstallDir;
      process.env.HOME = hashHome;
      const customPurge = uninstallGlobalDevSquad({ purgeState: true });
      assert.equal(
        fs.existsSync(path.join(sharedStateDir, 'sessions')),
        false,
        'Expected dev-squad sessions/ directory to be purged',
      );
      assert.equal(
        fs.existsSync(unrelatedFile),
        true,
        'Expected unrelated notes.txt inside DEV_SQUAD_STATE_DIR to survive --purge',
      );
      assert.ok(customPurge.skippedDirs?.includes(sharedStateDir));
    } finally {
      if (prevStateEnv === undefined) delete process.env.DEV_SQUAD_STATE_DIR;
      else process.env.DEV_SQUAD_STATE_DIR = prevStateEnv;
      if (prevInstallEnv === undefined) delete process.env.DEV_SQUAD_INSTALL_DIR;
      else process.env.DEV_SQUAD_INSTALL_DIR = prevInstallEnv;
      if (prevHomeEnv === undefined) delete process.env.HOME;
      else process.env.HOME = prevHomeEnv;
    }
  });

  it('packs a self-contained release tarball and installs cleanly on a simulated target machine via install.sh', () => {
    const repoRoot = process.cwd();
    execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'pack-release.mjs')], {
      cwd: repoRoot,
      stdio: 'ignore',
    });

    const tarball = path.join(repoRoot, 'release', 'dev-squad.tar.gz');
    const shaFile = path.join(repoRoot, 'release', 'dev-squad.tar.gz.sha256');
    assert.equal(fs.existsSync(tarball), true);
    assert.equal(fs.existsSync(shaFile), true);

    const remoteHome = path.join(tmpRoot, 'remote-machine-home');
    fs.mkdirSync(remoteHome, { recursive: true });

    const installOut = execFileSync(
      'sh',
      [path.join(repoRoot, 'scripts', 'install.sh')],
      {
        cwd: tmpRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: remoteHome,
          DEV_SQUAD_TARBALL: tarball,
          DEV_SQUAD_INSTALL_DIR: path.join(remoteHome, '.local', 'share', 'dev-squad'),
        },
      },
    );
    assert.ok(installOut.includes('Verified SHA-256 checksum'));

    const remoteBin = path.join(remoteHome, '.local', 'bin', 'dev-squad');
    assert.equal(fs.existsSync(remoteBin), true);

    const doctorOut = execFileSync(remoteBin, ['doctor'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: remoteHome },
    });
    assert.ok(doctorOut.includes('dev-squad doctor'));
    assert.ok(doctorOut.includes('Ready!'));

    // Verify install.sh refuses to `rm -rf` an INSTALL_DIR containing `.git`
    const gitProtectedDir = path.join(tmpRoot, 'git-clone-dir');
    fs.mkdirSync(path.join(gitProtectedDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(gitProtectedDir, ' precious.ts'), 'export const keep = true;\n');
    const refusedRun = spawnSync(
      'sh',
      [path.join(repoRoot, 'scripts', 'install.sh')],
      {
        cwd: tmpRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: remoteHome,
          DEV_SQUAD_TARBALL: tarball,
          DEV_SQUAD_INSTALL_DIR: gitProtectedDir,
        },
      },
    );
    assert.notEqual(refusedRun.status, 0);
    assert.ok(refusedRun.stderr.includes('Refusing to overwrite git checkout'));
    assert.equal(fs.existsSync(path.join(gitProtectedDir, ' precious.ts')), true);
  });
});

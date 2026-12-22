import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { brokerRequest, startBrokerServer } from '../src/broker/server.js';
import type { PollStopResult } from '../src/broker/relay.js';
import { SessionStateStore } from '../src/broker/state.js';
import { runHookCli } from '../src/hooks/handler.js';
import { JsonRpcStdioTransport } from '../src/mcp/jsonrpc.js';
import { runMcpStdioServer } from '../src/mcp/server.js';
import { getStateRoot, resolveActiveSession } from '../src/shared/paths.js';
import { executePlaybook } from '../src/shared/playbooks.js';
import { scanGitRadar } from '../src/shared/git-radar.js';
import {
  LINEUPS,
  type AgentState,
  type BoardItem,
  type PaneProbe,
  type PeerMessage,
  type RelayState,
  type SessionSnapshot,
  type WakeRequest,
  parseLineup,
  pathsOverlap,
} from '../src/shared/protocol.js';
import { TmuxController, buildTmuxEnv } from '../src/tmux/controller.js';
import { classifyPaneScreen, injectPromptIntoPane, probePane } from '../src/tmux/injector.js';
import { buildClaudeHookSettings } from '../src/hooks/claude-settings.js';
import { applyRawKeystrokeChunk, createInitialEditorState } from '../src/cockpit/app.js';
import { handleCockpitInput } from '../src/cockpit/commands.js';
import { wrapHighlightedText } from '../src/cockpit/render.js';
import { ENGINES } from '../src/engines/index.js';
import type { SessionEndResult } from '../src/shared/session-end.js';
import { COMMANDS, completeCommand, findCommand, tokenizeInput } from '../src/shared/commands.js';

async function signIn(loginUrl: string): Promise<string> {
  const res = await fetch(loginUrl);
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`Timed out waiting for: ${what}`);
}

describe('dev-squad core: broker, relay, quota-shield, radar, MCP, and hooks', () => {
  let tmpRoot: string;
  let origStateDir: string | undefined;
  let origRuntimeDir: string | undefined;

  before(() => {
    // Prefer /tmp over macOS's long /var/folders/.../T so Unix & tmux sockets stay << 104 bytes.
    const tmpBase = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
    tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'dsq-core-'));
    origStateDir = process.env.DEV_SQUAD_STATE_DIR;
    origRuntimeDir = process.env.DEV_SQUAD_RUNTIME_DIR;
    process.env.DEV_SQUAD_STATE_DIR = path.join(tmpRoot, 'state');
    process.env.DEV_SQUAD_RUNTIME_DIR = path.join(tmpRoot, 'rt');
  });

  after(() => {
    if (origStateDir === undefined) delete process.env.DEV_SQUAD_STATE_DIR;
    else process.env.DEV_SQUAD_STATE_DIR = origStateDir;
    if (origRuntimeDir === undefined) delete process.env.DEV_SQUAD_RUNTIME_DIR;
    else process.env.DEV_SQUAD_RUNTIME_DIR = origRuntimeDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('serves health, snapshot, SSE events, file-claim overlap detection, and blackboard CRUD', async () => {
    const broker = await startBrokerServer({
      sessionId: 'core-sse-1',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 'tmux-core-1',
    });

    try {
      const health = await brokerRequest<{ ok: boolean; sessionId: string }>(
        broker.socketPath,
        'GET',
        '/health',
      );
      assert.equal(health.ok, true);
      assert.equal(health.sessionId, 'core-sse-1');

      // Subscribe to SSE /events and verify live push
      const receivedSnapshots: SessionSnapshot[] = [];
      const sseReq = http.request(
        { socketPath: broker.socketPath, path: '/events', method: 'GET' },
        (res) => {
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            buf += chunk;
            let idx = buf.indexOf('\n\n');
            while (idx !== -1) {
              const packet = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              idx = buf.indexOf('\n\n');
              for (const line of packet.split('\n')) {
                if (line.startsWith('data: ')) {
                  receivedSnapshots.push(JSON.parse(line.slice(6)) as SessionSnapshot);
                }
              }
            }
          });
        },
      );
      sseReq.end();

      await until(() => receivedSnapshots.length >= 1, 'initial SSE snapshot');
      assert.ok(receivedSnapshots.length >= 1, 'Expected initial SSE snapshot');

      // Claim scopes with subdirectory overlap
      const cClaim = await brokerRequest<{ agent: AgentState; conflicts: string[] }>(
        broker.socketPath,
        'POST',
        '/agents/claim',
        { agent: 'claude', files: ['src/broker', 'src/shared/protocol.ts'], note: 'Core' },
      );
      assert.deepEqual(cClaim.conflicts, []);

      const gClaim = await brokerRequest<{ agent: AgentState; conflicts: string[] }>(
        broker.socketPath,
        'POST',
        '/agents/claim',
        { agent: 'gemini', files: ['src/cockpit', 'src/broker/server.ts'], note: 'Surface' },
      );
      assert.deepEqual(gClaim.conflicts, ['src/broker/server.ts']);

      // Upsert & update Blackboard item
      const b1 = await brokerRequest<{ item: BoardItem; board: BoardItem[] }>(
        broker.socketPath,
        'POST',
        '/board',
        {
          author: 'claude',
          kind: 'contract',
          title: 'Broker Socket API',
          detail: 'GET /health, GET /snapshot',
          status: 'open',
        },
      );
      assert.equal(b1.item.kind, 'contract');
      assert.equal(b1.board.length, 1);

      const b2 = await brokerRequest<{ item: BoardItem; board: BoardItem[] }>(
        broker.socketPath,
        'POST',
        '/board',
        {
          id: b1.item.id,
          author: 'gemini',
          kind: 'contract',
          title: 'Broker Socket API',
          detail: 'Agreed and verified',
          status: 'agreed',
        },
      );
      assert.equal(b2.board.length, 1);
      assert.equal(b2.item.status, 'agreed');

      await until(() => receivedSnapshots.length >= 4, 'live SSE pushes after mutations');
      assert.ok(receivedSnapshots.length >= 4, 'Expected live SSE pushes after mutations');
      sseReq.destroy();
    } finally {
      await broker.close();
    }
  });

  it('enforces idle wakeup, failed-wake rollback, busy poll-stop, 4-hop cap, user reset, and Quota-Shield', async () => {
    const wakes: WakeRequest[] = [];
    let shouldDeliverWake = true;

    const broker = await startBrokerServer({
      sessionId: 'core-relay-2',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 'tmux-core-2',
      maxHops: 4,
      onWakeAgent: async (req) => {
        wakes.push(req);
        return shouldDeliverWake
          ? { delivered: true }
          : { delivered: false, reason: 'pane busy' };
      },
    });

    try {
      await brokerRequest(broker.socketPath, 'POST', '/agents/status', {
        agent: 'claude',
        status: 'idle',
      });
      await brokerRequest(broker.socketPath, 'POST', '/agents/status', {
        agent: 'gemini',
        status: 'idle',
      });

      // Hop 1: idle wakeup claude -> gemini
      const send1 = await brokerRequest<{
        message: PeerMessage;
        wakeTriggered: boolean;
        relay: RelayState;
      }>(broker.socketPath, 'POST', '/messages/peer', {
        from: 'claude',
        to: 'gemini',
        kind: 'handoff',
        summary: 'Protocol ready',
        body: 'src/shared/protocol.ts landed',
      });
      assert.equal(send1.wakeTriggered, true);
      assert.equal(send1.relay.hopCount, 1);
      assert.equal(wakes.length, 1);
      assert.equal(wakes[0]?.target, 'gemini');

      // Failed wakeup reverts hopCount & wakeDispatched so poll-stop can still claim it!
      shouldDeliverWake = false;
      const sendRollback = await brokerRequest<{
        message: PeerMessage;
        wakeTriggered: boolean;
        relay: RelayState;
      }>(broker.socketPath, 'POST', '/messages/peer', {
        from: 'gemini',
        to: 'claude',
        kind: 'question',
        summary: 'Socket path length?',
        body: 'Confirm < 108 bytes',
      });
      assert.equal(sendRollback.wakeTriggered, false);
      assert.equal(sendRollback.message.wakeDispatched, false);
      assert.equal(sendRollback.relay.hopCount, 1);
      shouldDeliverWake = true;

      // Hop 2: Claude finishes turn via poll-stop and atomically claims the un-woken message!
      const stopClaude = await brokerRequest<PollStopResult>(
        broker.socketPath,
        'POST',
        '/relay/poll-stop',
        { agent: 'claude' },
      );
      assert.equal(stopClaude.shouldContinue, true);
      assert.equal(stopClaude.hop, 2);
      assert.ok(stopClaude.prompt?.includes('Socket path length?'));

      // Exhaust hops 3 and 4 while gemini is busy -> idle
      await brokerRequest(broker.socketPath, 'POST', '/agents/status', {
        agent: 'gemini',
        status: 'idle',
      });
      const send3 = await brokerRequest<{ wakeTriggered: boolean; relay: RelayState }>(
        broker.socketPath,
        'POST',
        '/messages/peer',
        { from: 'claude', to: 'gemini', kind: 'status', summary: 'Hop 3', body: 'ok' },
      );
      assert.equal(send3.wakeTriggered, true);
      assert.equal(send3.relay.hopCount, 3);

      await brokerRequest(broker.socketPath, 'POST', '/agents/status', {
        agent: 'claude',
        status: 'idle',
      });
      const send4 = await brokerRequest<{ wakeTriggered: boolean; relay: RelayState }>(
        broker.socketPath,
        'POST',
        '/messages/peer',
        { from: 'gemini', to: 'claude', kind: 'status', summary: 'Hop 4', body: 'ok' },
      );
      assert.equal(send4.wakeTriggered, true);
      assert.equal(send4.relay.hopCount, 4);

      // Hop 5 must be capped at 4/4!
      const send5 = await brokerRequest<{ wakeTriggered: boolean; relay: RelayState }>(
        broker.socketPath,
        'POST',
        '/messages/peer',
        { from: 'claude', to: 'gemini', kind: 'handoff', summary: 'Blocked at cap', body: 'cap' },
      );
      assert.equal(send5.wakeTriggered, false);
      assert.equal(send5.relay.hopCount, 4);
      assert.equal(send5.relay.pausedReason, 'hop_limit_reached');

      // User prompt resets hopCount to 0 and clears pausedReason
      const userReset = await brokerRequest<{ relay: RelayState }>(
        broker.socketPath,
        'POST',
        '/messages/user',
        { target: 'both', text: 'Continue phase 2' },
      );
      assert.equal(userReset.relay.hopCount, 0);
      assert.equal(userReset.relay.pausedReason, undefined);

      // Enable Quota-Shield: status/handoff to Claude stays queued without waking, review_request wakes Claude!
      await brokerRequest(broker.socketPath, 'POST', '/relay/config', {
        conserveClaude: true,
      });
      const shielded = await brokerRequest<{ wakeTriggered: boolean; relay: RelayState }>(
        broker.socketPath,
        'POST',
        '/messages/peer',
        { from: 'gemini', to: 'claude', kind: 'status', summary: 'Progress ping', body: 'fyi' },
      );
      assert.equal(shielded.wakeTriggered, false);
      assert.equal(shielded.relay.pausedReason, 'quota_shield_active');

      // Claude was woken by hop 4; it must report idle again before the next wake.
      await brokerRequest(broker.socketPath, 'POST', '/agents/status', {
        agent: 'claude',
        status: 'idle',
      });
      const reviewWake = await brokerRequest<{ wakeTriggered: boolean; relay: RelayState }>(
        broker.socketPath,
        'POST',
        '/messages/peer',
        {
          from: 'gemini',
          to: 'claude',
          kind: 'review_request',
          summary: 'Ready for final diff audit',
          body: 'Please review src/cockpit/*',
        },
      );
      assert.equal(reviewWake.wakeTriggered, true);
      assert.equal(reviewWake.relay.hopCount, 1);
    } finally {
      await broker.close();
    }
  });

  it('scans Git Collision Radar accurately on a real git repo', () => {
    const repoDir = fs.mkdtempSync(path.join(tmpRoot, 'radar-git-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'shared.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(repoDir, 'core.ts'), 'export const c = 1;\n');
    fs.writeFileSync(path.join(repoDir, 'rogue.ts'), 'export const r = 1;\n');

    const now = new Date().toISOString();
    const radar = scanGitRadar(repoDir, {
      claude: {
        id: 'claude',
        status: 'busy',
        updatedAt: now,
        claimedFiles: ['core.ts', 'shared.ts'],
      },
      gemini: {
        id: 'gemini',
        status: 'busy',
        updatedAt: now,
        claimedFiles: ['shared.ts', 'ui.ts'],
      },
    });

    assert.equal(radar.isGitRepo, true);
    assert.equal(radar.branch, 'main');
    assert.deepEqual(radar.claimConflicts, ['shared.ts']);
    assert.deepEqual(radar.undeclaredEdits, ['rogue.ts']);
    const sharedEntry = radar.dirtyFiles.find((f) => f.path === 'shared.ts');
    assert.equal(sharedEntry?.state, 'conflict');
    const coreEntry = radar.dirtyFiles.find((f) => f.path === 'core.ts');
    assert.equal(coreEntry?.state, 'claimed');
  });

  it('speaks both NDJSON and Content-Length MCP framing and gracefully handles standalone runs', async () => {
    const broker = await startBrokerServer({
      sessionId: 'core-mcp-3',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 'tmux-core-3',
    });

    try {
      // 1. Test NDJSON framing connected to active broker
      const ndIn = new PassThrough();
      const ndOut = new PassThrough();
      const ndLines: string[] = [];
      let ndBuf = '';
      ndOut.setEncoding('utf8');
      ndOut.on('data', (chunk: string) => {
        ndBuf += chunk;
        let idx = ndBuf.indexOf('\n');
        while (idx !== -1) {
          const line = ndBuf.slice(0, idx).trim();
          ndBuf = ndBuf.slice(idx + 1);
          if (line) ndLines.push(line);
          idx = ndBuf.indexOf('\n');
        }
      });

      const serverPromise = runMcpStdioServer({
        agent: 'claude',
        socketPath: broker.socketPath,
        sessionId: 'core-mcp-3',
        input: ndIn,
        output: ndOut,
      });

      ndIn.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`,
      );
      ndIn.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      ndIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
      ndIn.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'claim_scope',
            arguments: { files: ['src/broker'], note: 'Broker unit' },
          },
        })}\n`,
      );
      ndIn.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'peer_send',
            arguments: {
              kind: 'handoff',
              summary: 'UTF-8 check ◆ 🚀',
              body: 'Testing peer_send via MCP',
            },
          },
        })}\n`,
      );

      await until(() => ndLines.length >= 4, '4 NDJSON MCP replies');
      ndIn.end();
      await serverPromise;

      assert.equal(ndLines.length, 4);
      const listResp = JSON.parse(ndLines[1]!) as { result: { tools: Array<{ name: string }> } };
      assert.deepEqual(
        listResp.result.tools.map((t) => t.name),
        ['peer_send', 'peer_inbox', 'peer_status', 'claim_scope', 'squad_board', 'git_radar'],
      );

      // 2. Test Content-Length framing AND standalone fallback (no active session)
      const clIn = new PassThrough();
      const clOut = new PassThrough();
      let rawClOut = '';
      clOut.setEncoding('utf8');
      clOut.on('data', (c: string) => {
        rawClOut += c;
      });

      const emptyDir = fs.mkdtempSync(path.join(tmpRoot, 'standalone-'));
      const clPromise = runMcpStdioServer({
        agent: 'gemini',
        workspaceRoot: emptyDir,
        input: clIn,
        output: clOut,
      });

      const callPayload = JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'peer_inbox', arguments: { unreadOnly: true } },
      });
      clIn.write(`Content-Length: ${Buffer.byteLength(callPayload, 'utf8')}\r\n\r\n${callPayload}`);
      await until(() => rawClOut.includes('"isError":false'), 'Content-Length MCP reply');
      clIn.end();
      await clPromise;

      assert.ok(rawClOut.startsWith('Content-Length:'), 'Expected Content-Length framed reply');
      assert.ok(
        rawClOut.includes('Not running inside an active dev-squad session.'),
        'Expected clean standalone fallback text',
      );
      assert.ok(rawClOut.includes('"isError":false'));
    } finally {
      await broker.close();
    }
  });

  it('emits exact Antigravity protojson and Claude Code hook schemas and fails open on errors', async () => {
    const broker = await startBrokerServer({
      sessionId: 'core-hooks-4',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 'tmux-core-4',
    });

    const env = {
      DEV_SQUAD_SESSION_ID: 'core-hooks-4',
      DEV_SQUAD_SOCKET: broker.socketPath,
    };

    const runHook = async (
      argv: string[],
      stdinObj: Record<string, unknown>,
      customEnv: NodeJS.ProcessEnv = env,
    ): Promise<Record<string, unknown>> => {
      let out = '';
      const code = await runHookCli(argv, {
        stdinText: JSON.stringify(stdinObj),
        writeStdout: (s) => {
          out += s;
        },
        env: customEnv,
      });
      assert.equal(code, 0);
      return JSON.parse(out.trim()) as Record<string, unknown>;
    };

    try {
      // 1. Fails open with {} when DEV_SQUAD_SESSION_ID/SOCKET unset
      const standaloneOut = await runHook(
        ['--platform', 'agy', '--event', 'SessionStart'],
        { workspacePaths: [tmpRoot] },
        {},
      );
      assert.deepEqual(standaloneOut, {});

      // 2. Antigravity SessionStart injects dual-agent systemMessage step
      const agyStart = await runHook(
        ['--platform', 'agy', '--event', 'SessionStart'],
        { workspacePaths: [tmpRoot] },
      );
      const injectSteps = agyStart.injectSteps as Array<{
        systemMessage: { systemMessage: string };
      }>;
      assert.equal(Array.isArray(injectSteps), true);
      assert.ok(injectSteps[0]?.systemMessage.systemMessage.includes('dev-squad Active Session'));

      // 3. Antigravity PreInvocation invocationNum=0 sets gemini busy
      const agyPre = await runHook(
        ['--platform', 'agy', '--event', 'PreInvocation'],
        { invocationNum: 0 },
      );
      assert.deepEqual(agyPre, {});
      assert.equal(broker.getSnapshot().agents.gemini.status, 'busy');

      // Queue peer message from claude -> gemini while gemini is busy
      await brokerRequest(broker.socketPath, 'POST', '/messages/peer', {
        from: 'claude',
        to: 'gemini',
        kind: 'handoff',
        summary: 'API ready for wiring',
        body: 'Wire CLI against /snapshot',
      });

      // 4. Antigravity Stop returns {"decision":"continue","reason":"..."}
      const agyStopContinue = await runHook(
        ['--platform', 'agy', '--event', 'Stop'],
        { terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      );
      assert.equal(agyStopContinue.decision, 'continue');
      assert.ok(String(agyStopContinue.reason).includes('API ready for wiring'));

      // 5. Antigravity Stop with continuationActive=true marks idle & returns {}
      const agyStopBreak = await runHook(
        ['--platform', 'agy', '--event', 'Stop'],
        { terminationReason: 'NO_TOOL_CALL', continuationActive: true },
      );
      assert.deepEqual(agyStopBreak, {});
      assert.equal(broker.getSnapshot().agents.gemini.status, 'idle');

      // 6. Claude UserPromptSubmit -> busy, Stop -> {"decision":"block","reason":"..."}
      await runHook(['--platform', 'claude', '--event', 'UserPromptSubmit'], {});
      assert.equal(broker.getSnapshot().agents.claude.status, 'busy');

      await brokerRequest(broker.socketPath, 'POST', '/messages/peer', {
        from: 'gemini',
        to: 'claude',
        kind: 'review_result',
        summary: 'Found 1 edge case in retry loop',
        body: 'Check timeout handling at server.ts:140',
      });

      const claudeStopBlock = await runHook(
        ['--platform', 'claude', '--event', 'Stop'],
        { stop_hook_active: false },
      );
      assert.equal(claudeStopBlock.decision, 'block');
      assert.ok(String(claudeStopBlock.reason).includes('Found 1 edge case'));

      const claudeStopDone = await runHook(
        ['--platform', 'claude', '--event', 'Stop'],
        { stop_hook_active: true },
      );
      assert.deepEqual(claudeStopDone, {});
      assert.equal(broker.getSnapshot().agents.claude.status, 'idle');

      // 7. Twin-AGY mode: --platform agy with DEV_SQUAD_AGENT=claude routes to claude slot as AGY-Core
      const twinAlphaStart = await runHook(
        ['--platform', 'agy', '--event', 'SessionStart'],
        { workspacePaths: [tmpRoot] },
        {
          ...env,
          DEV_SQUAD_LINEUP: 'twin-agy',
          DEV_SQUAD_AGENT: 'claude',
        },
      );
      const twinSteps = twinAlphaStart.injectSteps as Array<{
        systemMessage: { systemMessage: string };
      }>;
      assert.ok(
        twinSteps[0]?.systemMessage.systemMessage.includes('AGY-Core'),
        'Expected Twin-AGY left pane to receive AGY-Core persona',
      );
    } finally {
      await broker.close();
    }
  });

  const post = <T>(broker: { socketPath: string }, route: string, body: unknown): Promise<T> =>
    brokerRequest<T>(broker.socketPath, 'POST', route, body);

  const callTool = async (
    broker: { socketPath: string },
    sessionId: string,
    agent: 'claude' | 'gemini',
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string }> => {
    const input = new PassThrough();
    const output = new PassThrough();
    const reply = new Promise<string>((resolve) => {
      let buf = '';
      output.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\n')) resolve(buf);
      });
    });
    const server = runMcpStdioServer({
      agent,
      sessionId,
      socketPath: broker.socketPath,
      input,
      output,
    });
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`,
    );
    const { result } = JSON.parse(await reply) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    input.end();
    await server;
    return { isError: result.isError, text: result.content[0]!.text };
  };

  it('rejects cross-site, rebound and malformed web requests without crashing', async () => {
    const dispatched: string[] = [];
    let delivered = true;
    const broker = await startBrokerServer({
      sessionId: 'core-web-5',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 't',
      enableWebPort: true,
      onUserDispatch: async ({ text }) => {
        dispatched.push(text);
        return delivered ? { delivered } : { delivered, reason: 'pane is gone' };
      },
    });
    const { port, host } = new URL(broker.webUrl!);
    const Cookie = await signIn(broker.createWebLoginUrl()!);
    const request = (
      method: string,
      route: string,
      headers: Record<string, string>,
      body?: string,
    ): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, method, path: route, headers: { Cookie, ...headers } },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    const prompt = JSON.stringify({ target: 'claude', text: 'hi', dispatchWake: true });
    const json = { 'Content-Type': 'application/json' };

    try {
      assert.equal(await request('GET', '/snapshot', { Host: `evil.example:${port}` }), 403);
      assert.equal(
        await request('POST', '/messages/user', { Host: host, Origin: 'https://evil.example', ...json }, prompt),
        403,
      );
      assert.equal(
        await request('POST', '/messages/user', { Host: host, 'Content-Type': 'text/plain' }, prompt),
        415,
      );
      assert.deepEqual(dispatched, []);

      assert.equal(await request('GET', '//', { Host: host }), 400);
      assert.equal(await request('POST', '/board', { Host: host, ...json }, '{oops'), 400);

      assert.equal(
        await request('POST', '/messages/user', { Host: host, Origin: `http://${host}`, ...json }, prompt),
        200,
      );
      assert.deepEqual(dispatched, ['hi']);

      delivered = false;
      broker.store.setAgentStatus('claude', 'idle');
      await brokerRequest(broker.socketPath, 'POST', '/agents/status', { agent: 'claude', status: 'idle' });
      assert.equal(await request('POST', '/messages/user', { Host: host, ...json }, prompt), 502);
    } finally {
      await broker.close();
    }
  });

  it('keeps omitted board fields on update and reports rejected tool calls as errors', async () => {
    const broker = await startBrokerServer({
      sessionId: 'core-board-6',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 't',
    });
    const call = (name: string, args: Record<string, unknown>) =>
      callTool(broker, 'core-board-6', 'claude', name, args);
    try {
      await call('squad_board', { action: 'upsert', id: 'c1', kind: 'contract', title: 'API', detail: 'type X = 1' });
      const update = await call('squad_board', { action: 'upsert', id: 'c1', status: 'agreed' });
      const { updated } = JSON.parse(update.text) as { updated: BoardItem };
      assert.deepEqual(
        [updated.kind, updated.title, updated.detail, updated.status],
        ['contract', 'API', 'type X = 1', 'agreed'],
      );

      const missing = await call('squad_board', { action: 'upsert', id: 'nope', status: 'done' });
      assert.equal(missing.isError, true);
      const badKind = await call('peer_send', { kind: 'bogus', summary: 's', body: 'b' });
      assert.equal(badKind.isError, true);
      assert.match(badKind.text, /Invalid peer message kind/);
    } finally {
      await broker.close();
    }
  });

  it('delivers held messages on resume, wakes once per burst, and tracks reads per agent', async () => {
    const wakes: WakeRequest[] = [];
    const broker = await startBrokerServer({
      sessionId: 'core-pending-7',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 't',
      onWakeAgent: async (req) => {
        wakes.push(req);
        return { delivered: true };
      },
    });
    const send = (summary: string) =>
      post(broker, '/messages/peer', { from: 'claude', to: 'gemini', kind: 'status', summary, body: '' });
    const idle = () => post(broker, '/agents/status', { agent: 'gemini', status: 'idle' });
    const unread = async (agent: string) =>
      (await post<{ messages: PeerMessage[] }>(broker, '/inbox', { agent, unreadOnly: true })).messages;

    try {
      await idle();
      await post(broker, '/relay/config', { enabled: false });
      const held = await callTool(broker, 'core-pending-7', 'claude', 'peer_send', {
        kind: 'status',
        summary: 'held',
        body: '',
      });
      assert.match(held.text, /auto-relay is paused/);
      assert.equal(wakes.length, 0);
      await post(broker, '/relay/config', { enabled: true, resetHops: true });
      assert.equal(wakes.length, 1);

      await idle();
      wakes.length = 0;
      await Promise.all([send('one'), send('two'), send('three')]);
      assert.equal(wakes.length, 1);

      // Whatever missed the wake is delivered by the Stop hook.
      const stop = await post<PollStopResult>(broker, '/relay/poll-stop', { agent: 'gemini' });
      assert.equal(stop.shouldContinue, true);
      assert.equal(stop.messages?.length, 2);

      await post(broker, '/messages/user', { target: 'both', text: 'hello both' });
      assert.ok((await unread('claude')).some((m) => m.body === 'hello both'));
      assert.ok((await unread('gemini')).some((m) => m.body === 'hello both'));
      assert.equal((await unread('gemini')).length, 0);
    } finally {
      await broker.close();
    }
  });

  it('delivers through a continued Stop, ignores compaction, and answers while git is slow', async () => {
    const slowBin = fs.mkdtempSync(path.join(tmpRoot, 'slow-git-'));
    fs.writeFileSync(path.join(slowBin, 'git'), '#!/bin/sh\nsleep 2\nexit 1\n', { mode: 0o755 });
    const origPath = process.env.PATH;
    process.env.PATH = `${slowBin}${path.delimiter}${origPath}`;
    const broker = await startBrokerServer({
      sessionId: 'core-slow-8',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 't',
    });
    const sse = http.request({ socketPath: broker.socketPath, path: '/events' }, (res) => res.resume());
    sse.on('error', () => {});
    sse.end();
    const hook = async (event: string, stdin: Record<string, unknown>) => {
      let out = '';
      await runHookCli(['--platform', 'claude', '--event', event], {
        stdinText: JSON.stringify(stdin),
        writeStdout: (s) => {
          out += s;
        },
        env: { DEV_SQUAD_SESSION_ID: 'core-slow-8', DEV_SQUAD_SOCKET: broker.socketPath },
      });
      return JSON.parse(out) as { decision?: string; reason?: string };
    };
    try {
      await hook('UserPromptSubmit', {});
      await hook('SessionStart', { source: 'compact' });
      assert.equal(broker.getSnapshot().agents.claude.status, 'busy');

      await post(broker, '/messages/peer', { from: 'gemini', to: 'claude', kind: 'handoff', summary: 'IMPORTANT', body: '' });
      const started = Date.now();
      const result = await hook('Stop', { stop_hook_active: true });
      assert.equal(result.decision, 'block');
      assert.match(result.reason ?? '', /IMPORTANT/);
      assert.ok(Date.now() - started < 1000, 'Stop hook must not wait for git');
    } finally {
      process.env.PATH = origPath;
      sse.destroy();
      await broker.close();
    }
  });

  it('matches globs, absolute claims, renames and subdirectory workspaces on the radar', async () => {
    assert.equal(pathsOverlap('src/**/*.ts', 'src/a.ts'), true);
    assert.equal(pathsOverlap('src/**/*.ts', 'src/a/b.ts'), true);
    assert.equal(pathsOverlap('src/*.ts', 'src/a.css'), false);
    assert.equal(pathsOverlap('src/**', 'src/a/b.ts'), true);
    assert.equal(pathsOverlap('src/*.ts', 'src'), true);
    assert.equal(pathsOverlap('src/*.ts', 'tests/*.ts'), false);
    assert.equal(pathsOverlap('.', 'anything/here.ts'), true);
    assert.equal(pathsOverlap('app/[id]/page.tsx', 'app/i/page.tsx'), false);
    assert.equal(pathsOverlap('src/a', 'src/ab'), false);

    const repo = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, 'subdir-git-')));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: repo, stdio: 'ignore' });
    const pkg = path.join(repo, 'pkg');
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, 'old.ts'), 'export const something = 1;\n');
    git('init', '-b', 'main');
    git('add', '.');
    git('commit', '-m', 'init');
    git('mv', 'pkg/old.ts', 'pkg/new é.ts');
    fs.writeFileSync(path.join(repo, 'outside.ts'), 'x');

    const broker = await startBrokerServer({ sessionId: 'core-sub-9', workspaceRoot: pkg, tmuxSessionName: 't' });
    try {
      await post(broker, '/agents/claim', { agent: 'claude', files: [path.join(pkg, 'new é.ts')] });
      const { radar } = await brokerRequest<{ radar: NonNullable<SessionSnapshot['radar']> }>(
        broker.socketPath,
        'GET',
        '/radar',
      );
      assert.deepEqual(
        radar.dirtyFiles.map((f) => [f.path, f.state]).sort(),
        [['../outside.ts', 'unclaimed'], ['new é.ts', 'claimed']],
      );
    } finally {
      await broker.close();
    }
  });

  it('never attaches to another session when the named one is gone', async () => {
    const broker = await startBrokerServer({ sessionId: 'core-live-10', workspaceRoot: tmpRoot, tmuxSessionName: 't' });
    try {
      assert.equal(resolveActiveSession({ workspaceRoot: tmpRoot })?.sessionId, 'core-live-10');
      assert.equal(resolveActiveSession({ sessionId: 'core-dead', workspaceRoot: tmpRoot }), null);
    } finally {
      await broker.close();
    }
  });

  it('reports playbooks that did not reach an agent and hands the baton the requested way', async () => {
    const broker = await startBrokerServer({ sessionId: 'core-baton-11', workspaceRoot: tmpRoot, tmuxSessionName: 't' });
    const targets: string[] = [];
    try {
      const outcome = await executePlaybook(
        {
          socketPath: broker.socketPath,
          dispatchToAgent: async (target) => {
            targets.push(target);
            return { delivered: false, reason: 'pane is gone' };
          },
        },
        'baton',
        '@claude finish the tests',
      );
      assert.deepEqual(targets, ['claude']);
      assert.equal(outcome.ok, false);
      assert.match(outcome.summary, /pane is gone/);
    } finally {
      await broker.close();
    }
  });

  it('builds the layout under base-index 1 and serialises concurrent pastes', async () => {
    const socketName = `dsq-core-${process.pid}`;
    const tmux = new TmuxController('dsq-base-index', socketName);
    const origHome = process.env.HOME;
    const origXdg = process.env.XDG_CONFIG_HOME;
    const home = fs.mkdtempSync(path.join(tmpRoot, 'tmux-home-'));
    fs.writeFileSync(path.join(home, '.tmux.conf'), 'set -g base-index 1\nset -g pane-base-index 1\n');
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = home;
    try {
      const panes = tmux.createThreePaneLayout({
        sessionName: 'dsq-base-index',
        workspaceRoot: tmpRoot,
        leftCommand: 'exec cat',
        rightCommand: 'exec cat',
        cockpitCommand: 'exec cat',
        leftTitle: 'l',
        rightTitle: 'r',
        cockpitTitle: 'c',
      });
      const results = await Promise.all(
        ['AAA', 'B\x1b[201~BB'].map((text) =>
          injectPromptIntoPane({ paneId: panes.claude, text, tmuxSocketName: socketName }),
        ),
      );
      assert.ok(results.every((r) => r.delivered));
      await until(
        () => tmux.capturePane(panes.claude).split('\n').filter(Boolean).length >= 4,
        'concurrent pastes echoed by cat',
      );
      const lines = tmux.capturePane(panes.claude).split('\n').filter(Boolean);
      assert.deepEqual(lines, ['AAA', 'AAA', 'B[201~BB', 'B[201~BB']);

      // Scrolled back, Enter would go to copy mode; cat only echoes the line if it arrives.
      execFileSync('tmux', ['-L', socketName, 'copy-mode', '-t', panes.gemini], {
        env: buildTmuxEnv(socketName),
      });
      await injectPromptIntoPane({ paneId: panes.gemini, text: 'CCC', tmuxSocketName: socketName });
      await until(
        () => tmux.capturePane(panes.gemini).split('\n').filter(Boolean).length >= 2,
        'copy-mode paste echoed by cat',
      );
      assert.deepEqual(tmux.capturePane(panes.gemini).split('\n').filter(Boolean), ['CCC', 'CCC']);
      assert.equal((await probePane(panes.gemini, socketName)).state, 'unknown');
      assert.equal((await probePane('%999', socketName)).state, 'gone');
    } finally {
      tmux.killServerIfIsolated();
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = origXdg;
    }
  });

  it('requires a single-use sign-in link for the dashboard', async () => {
    const broker = await startBrokerServer({
      sessionId: 'core-login-13',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 't',
      enableWebPort: true,
    });
    const base = broker.webUrl!;
    try {
      for (const route of ['/', '/snapshot', '/events', '/health', '/web/login-url']) {
        const res = await fetch(base + route);
        await res.body?.cancel();
        assert.equal(res.status, 401, route);
      }
      const post = await fetch(`${base}/messages/user`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(post.status, 401);
      assert.equal((await fetch(`${base}/login?ticket=wrong`)).status, 401);

      const login = await brokerRequest<{ url: string; launcherPath: string }>(
        broker.socketPath,
        'GET',
        '/web/login-url',
      );
      assert.equal(fs.statSync(login.launcherPath).mode & 0o777, 0o600);
      assert.ok(fs.readFileSync(login.launcherPath, 'utf8').includes(login.url));
      const first = await fetch(login.url);
      const setCookie = first.headers.get('set-cookie')!;
      assert.match(setCookie, /HttpOnly; SameSite=Strict/);
      assert.equal((await fetch(login.url)).status, 401, 'link works once');

      const headers = { Cookie: setCookie.split(';')[0]! };
      const snap = await fetch(`${base}/snapshot`, { headers });
      assert.equal(snap.status, 200);
      const text = await snap.text();
      assert.ok(!text.includes('ticket='), 'snapshot must not leak links');
      assert.equal((await fetch(`${base}/web/login-url`, { headers })).status, 404);
    } finally {
      await broker.close();
    }
  });

  it('queues prompts for busy agents and never types into an open dialog', async () => {
    const pasted: string[] = [];
    const screens: Record<string, PaneProbe> = {
      claude: { state: 'ready', screen: 'a' },
      gemini: { state: 'ready', screen: 'b' },
    };
    const broker = await startBrokerServer({
      sessionId: 'core-queue-14',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 't',
      probeIntervalMs: 60_000,
      onProbeAgent: async (agent) => screens[agent]!,
      onUserDispatch: async ({ target, text }) => {
        pasted.push(`${target}:${text}`);
        return { delivered: true };
      },
      onWakeAgent: async ({ target }) => {
        pasted.push(`${target}:wake`);
        return { delivered: true };
      },
    });
    const post = <T>(route: string, body: unknown): Promise<T> =>
      brokerRequest<T>(broker.socketPath, 'POST', route, body);
    const queued = () => broker.getSnapshot().queuedPrompts!;
    try {
      await post('/agents/status', { agent: 'claude', status: 'busy' });
      await post('/agents/status', { agent: 'gemini', status: 'idle' });
      const both = await broker.dispatchPrompt('both', 'one');
      assert.deepEqual([both.delivered, both.queued], [true, ['claude']]);
      assert.deepEqual(pasted, ['gemini:one']);

      const review = await executePlaybook(
        {
          socketPath: broker.socketPath,
          dispatchToAgent: async () => ({ delivered: true, queued: ['claude'] }),
        },
        'review',
        '@claude',
      );
      assert.match(review.summary, /Queued for @claude until free/);

      // Queued user prompts are delivered in order, one per turn, before peer messages.
      await broker.dispatchPrompt('claude', 'two');
      await post('/messages/peer', { from: 'gemini', to: 'claude', kind: 'status', summary: 'hi', body: '' });
      const stop = await post<PollStopResult>('/relay/poll-stop', { agent: 'claude' });
      assert.equal(stop.shouldContinue, false);
      await until(() => pasted.includes('claude:one'), 'first queued prompt');
      assert.deepEqual(queued().map((p) => p.text), ['two']);
      await post('/agents/status', { agent: 'claude', status: 'busy' });

      // Dialog: held, even when asked to send now, and peers do not wake it.
      screens.claude = { state: 'dialog', detail: 'Run rm?' };
      const { id } = queued()[0]!;
      const forced = await post<{ delivered: boolean; blocked?: string }>('/queue/send', { id });
      assert.deepEqual([forced.delivered, forced.blocked], [false, 'dialog']);
      const { status, statusReason } = broker.getSnapshot().agents.claude;
      assert.deepEqual([status, statusReason], ['waiting', 'Run rm?']);
      const held = await broker.dispatchPrompt('claude', 'three');
      assert.deepEqual([held.delivered, held.blocked], [true, 'dialog']);
      await post('/agents/status', { agent: 'claude', status: 'idle' });
      await new Promise((r) => setTimeout(r, 500));
      assert.ok(!pasted.includes('claude:two') && !pasted.includes('claude:wake'));

      screens.claude = { state: 'busy' };
      assert.equal((await post<{ delivered: boolean }>('/queue/send', { id })).delivered, true);
      assert.equal(pasted.at(-1), 'claude:two');
      const cancel = await post<{ cancelled: boolean }>('/queue/cancel', { id: queued()[0]!.id });
      assert.deepEqual([cancel.cancelled, queued().length], [true, 0]);
      await assert.rejects(post('/queue/send', { id }), /no longer queued/);

      screens.claude = { state: 'gone' };
      assert.equal((await broker.dispatchPrompt('claude', 'four')).delivered, false);
    } finally {
      await broker.close();
    }
  });

  it('corrects stuck statuses from the screen and wakes the agent for waiting messages', async () => {
    let wakes = 0;
    let screen: PaneProbe = { state: 'busy' };
    const broker = await startBrokerServer({
      sessionId: 'core-watchdog-15',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 't',
      probeIntervalMs: 20,
      onProbeAgent: async (agent) => (agent === 'claude' ? screen : { state: 'unknown' }),
      onWakeAgent: async () => {
        wakes++;
        return { delivered: true };
      },
    });
    const status = () => broker.getSnapshot().agents.claude.status;
    const set = (value: string) =>
      brokerRequest(broker.socketPath, 'POST', '/agents/status', { agent: 'claude', status: value });
    try {
      await set('busy');
      await brokerRequest(broker.socketPath, 'POST', '/messages/peer', {
        from: 'gemini', to: 'claude', kind: 'question', summary: 'q', body: 'b',
      });
      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual([status(), wakes], ['busy', 0]);
      screen = { state: 'ready', screen: 'prompt' };
      await until(() => status() === 'idle' && wakes === 1, 'idle after an interrupt');
      screen = { state: 'dialog', detail: 'Trust this folder?' };
      await until(() => status() === 'waiting', 'waiting on a dialog');
      screen = { state: 'busy' };
      await until(() => status() === 'busy', 'busy after the answer');
      await set('limited');
      screen = { state: 'ready', screen: 'prompt' };
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(status(), 'limited');
      screen = { state: 'gone' };
      await until(() => status() === 'offline', 'offline when the pane closes');
    } finally {
      await broker.close();
    }
  });

  it('recognises real agent screens', () => {
    const rule = '─'.repeat(40);
    const cases: Array<[PaneProbe['state'], string[]]> = [
      ['busy', ['✻ Philosophizing… (3m 15s · ↓ 19.7k tokens)', rule, '❯ ', rule, '  ⏵⏵ auto mode on · esc to interrupt']],
      ['busy', ['⡿  Calling MCP tool...', rule, '>', rule, 'esc to cancel          auto · Gemini']],
      ['ready', ['● Done.', '✻ Baked for 3m 15s', rule, '❯ ', rule, '  ⏵⏵ auto mode on (shift+tab to cycle)']],
      ['ready', ['❯ 1. fix this', '  2. and that', '● Done.', rule, '❯ ', rule, '  ? for shortcuts']],
      ['dialog', ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel · Tab to amend']],
      ['dialog', [' ❯ ✔ Auto (match terminal)', '   Dark mode', ' ↑/↓ to navigate · enter to continue']],
      ['dialog', ['Select login method:', '> 1. Continue with Google', '  2. Use enterprise SSO', '  ↑/↓ Navigate · enter Select']],
      ['unknown', ['loading']],
    ];
    for (const [state, lines] of cases) {
      assert.equal(classifyPaneScreen(lines.join('\n')).state, state, lines.join('\n'));
    }
    assert.equal(classifyPaneScreen(cases[4]![1].join('\n')).detail, 'Do you want to proceed?');
  });

  it('maps Claude hooks to statuses and ignores late ones', async () => {
    const sessionId = 'core-hooks-17';
    const broker = await startBrokerServer({ sessionId, workspaceRoot: tmpRoot, tmuxSessionName: 't' });
    const fire = async (event: string, payload: Record<string, unknown> = {}): Promise<string> => {
      let out = '';
      await runHookCli(['--platform', 'claude', '--event', event], {
        stdinText: JSON.stringify(payload),
        writeStdout: (t) => (out += t),
        env: { DEV_SQUAD_SESSION_ID: sessionId, DEV_SQUAD_SOCKET: broker.socketPath },
      });
      assert.equal(out, '{}\n', event);
      return broker.getSnapshot().agents.claude.status;
    };
    try {
      assert.equal(await fire('UserPromptSubmit'), 'busy');
      assert.equal(await fire('PermissionRequest', { tool_name: 'Bash' }), 'waiting');
      assert.match(broker.getSnapshot().agents.claude.statusReason!, /Bash/);
      assert.equal(await fire('PostToolUse'), 'busy');
      assert.equal(await fire('Interrupt'), 'idle');
      assert.equal(await fire('PostToolUse'), 'idle');
      assert.equal(await fire('StopFailure', { error: 'rate_limit' }), 'limited');
      assert.equal(await fire('Notification', { notification_type: 'idle_prompt' }), 'limited');
      assert.equal(await fire('UserPromptSubmit'), 'busy');
      assert.equal(broker.getSnapshot().agents.claude.statusReason, undefined);
      assert.equal(await fire('SessionEnd', { reason: 'clear' }), 'busy');
      assert.equal(await fire('SessionEnd', { reason: 'other' }), 'offline');
    } finally {
      await broker.close();
    }
    assert.ok(buildClaudeHookSettings('x', '2.1.353 (Claude Code)').hooks.Interrupt);
    assert.equal(buildClaudeHookSettings('x', '2.1.300').hooks.Interrupt, undefined);
    assert.equal(buildClaudeHookSettings('x').hooks.Interrupt, undefined);
  });

  it('describes commands once and tokenizes input without losing text', () => {
    const names = COMMANDS.flatMap((c) => [c.name, ...c.aliases]);
    assert.equal(new Set(names).size, names.length);
    assert.equal(findCommand('/shield')?.name, 'conserve');
    assert.deepEqual(completeCommand('/re', 'web').map((c) => c.name), ['review', 'resume']);
    const kinds = (raw: string): string => {
      const tokens = tokenizeInput(raw);
      assert.equal(tokens.map((t) => t.text).join(''), raw);
      return tokens.filter((t) => t.text.trim()).map((t) => `${t.kind}=${t.text.trim()}`).join(' ');
    };
    assert.equal(kinds('/review @claude main src/a.ts'), 'command=/review target=@claude arg=main path=src/a.ts');
    assert.equal(kinds('  @gemini fix  README.md, and/or this'), 'target=@gemini text=fix path=README.md, text=and/or this');
    assert.equal(kinds('see src/broker 2/4'), 'text=see path=src/broker text=2/4');
    assert.equal(kinds('/spl'), 'command=/spl');
    assert.equal(kinds('/spl x'), 'unknown-command=/spl text=x');
    assert.equal(kinds(''), '');
  });

  it('ends a session only when nothing is unfinished or the user confirms', async () => {
    let ended = 0;
    let quits = 0;
    const broker = await startBrokerServer({
      sessionId: 'core-end-session',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 't-end',
      enableWebPort: 0,
      onEndSession: async () => {
        ended++;
        await broker.close();
      },
    });
    const end = (body: unknown) =>
      brokerRequest<SessionEndResult>(broker.socketPath, 'POST', '/session/end', body);
    const type = (line: string) =>
      handleCockpitInput(line, {
        socketPath: broker.socketPath,
        currentTarget: 'both',
        setTarget: () => {},
        dispatchPrompt: async () => ({ delivered: true }),
        requestQuit: () => {
          quits++;
        },
      });
    try {
      const unsigned = await fetch(`${broker.webUrl}/session/end`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"confirm":true}',
      });
      assert.equal(unsigned.status, 401);

      broker.store.setAgentStatus('claude', 'busy');
      const refused = await end({});
      assert.equal(refused.ending, false);
      assert.match(refused.blockers.join(), /is working/);
      assert.equal((await end({ confirm: 'true' })).ending, false, 'only a real boolean confirms');

      const guarded = await type('/exit');
      assert.ok(!guarded.quitting && guarded.flash.includes('/exit now'));
      assert.ok(!(await type('/exit later')).quitting);
      assert.equal(quits, 0);
      assert.equal((await type('/quit now')).quitting, true);
      broker.store.setAgentStatus('claude', 'idle');
      assert.equal((await type('/exit')).quitting, true);
      assert.equal(quits, 2);
      assert.equal(ended, 0);

      const cookie = await signIn(broker.createWebLoginUrl()!);
      const events = await fetch(`${broker.webUrl}/events`, { headers: { cookie } });
      broker.store.setAgentStatus('claude', 'busy');
      assert.equal((await end({ confirm: true })).ending, true);
      assert.match(await events.text(), /event: ended\ndata: \{\}/);
      await until(() => !fs.existsSync(broker.socketPath), 'broker shutdown');
      assert.equal(ended, 1);
    } finally {
      await broker.close();
    }
  });

  it('edits several lines in the Cockpit and sends them as one prompt', () => {
    const sent: string[] = [];
    const feed = (ed: ReturnType<typeof createInitialEditorState>, keys: string) =>
      applyRawKeystrokeChunk(ed, keys, { onSubmit: (line) => sent.push(line), onQuit: () => {} });
    // Ctrl+J, Alt+Enter, then Shift+Enter in both encodings.
    for (const key of ['\n', '\x1b\r', '\x1b[13;2u', '\x1b[27;2;13~']) {
      const ed = createInitialEditorState(false);
      feed(ed, `one${key}two`);
      assert.equal(ed.inputBuffer, 'one\ntwo');
      feed(ed, '\x1b[A!');
      assert.equal(ed.inputBuffer, 'one!\ntwo', 'Up moves a line before it touches history');
      feed(ed, '\x1b[B\x1b[H>');
      assert.equal(ed.inputBuffer, 'one!\n>two');
      feed(ed, '\r');
      assert.equal(ed.inputBuffer, '');
    }
    assert.deepEqual(sent, Array(4).fill('one!\n>two'));

    const pasted = createInitialEditorState(false);
    feed(pasted, '\x1b[200~a\r\n\r\nb\tc\x1b[201~');
    assert.equal(pasted.inputBuffer, 'a\n\nb  c');
    assert.equal(sent.length, 4, 'a paste never submits');

    const { lines, totalCodePoints } = wrapHighlightedText('ab\n\ncd\n', 20, 20);
    assert.equal(totalCodePoints, 7);
    assert.deepEqual(lines.map((l) => [l.startCp, l.endCp, l.cols]), [[0, 3, 2], [3, 4, 0], [4, 7, 2], [7, 7, 0]]);
    assert.ok(!lines.some((l) => l.ansi.includes('\n')));
  });

  it('starts either engine in either slot and refuses a foreign temp state folder', () => {
    for (const [name, slots] of Object.entries(LINEUPS)) {
      assert.equal(parseLineup(name), name);
      for (const id of ['claude', 'gemini'] as const) {
        assert.equal(slots[id].id, id);
        assert.equal(ENGINES[slots[id].engine].id, slots[id].engine);
      }
    }
    assert.equal(parseLineup('toString'), undefined);
    assert.equal(parseLineup(undefined), undefined);

    const bin = path.join(tmpRoot, 'engine-bin');
    const home = path.join(tmpRoot, 'engine-home');
    const sessionDir = path.join(tmpRoot, "it's a session");
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(home, '.local'), { recursive: true });
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho 2.1.0\n', { mode: 0o755 });
    const saved = { ...process.env };
    try {
      process.env.PATH = `${bin}:${saved.PATH}`;
      const command = ENGINES.claude.buildCommand({
        agent: 'gemini',
        sessionId: 'sq-engine',
        sessionDir,
        socketPath: '/tmp/x.sock',
        workspaceRoot: tmpRoot,
        lineup: 'claude+agy',
        nodeBin: process.execPath,
        distRoot: '/dist',
      });
      const [, , config] = execFileSync('sh', ['-c', `printf '%s\\n' ${command}`], { encoding: 'utf8' }).split('\n');
      const mcp = JSON.parse(fs.readFileSync(config!, 'utf8'));
      assert.equal(mcp.mcpServers['dev-squad'].env.DEV_SQUAD_AGENT, 'gemini');

      // ~/.local/state cannot be created, so the shared temp folder is used.
      fs.writeFileSync(path.join(home, '.local', 'state'), 'not a folder');
      const tmp = path.join(tmpRoot, 'shared-tmp');
      const planted = path.join(tmp, `dev-squad-state-${process.getuid!()}`);
      fs.mkdirSync(path.join(tmp, 'elsewhere'), { recursive: true });
      fs.symlinkSync(path.join(tmp, 'elsewhere'), planted);
      delete process.env.DEV_SQUAD_STATE_DIR;
      process.env.HOME = home;
      process.env.TMPDIR = tmp;
      assert.throws(() => getStateRoot(), /not owned/);
      fs.unlinkSync(planted);
      fs.mkdirSync(planted, { mode: 0o755 });
      assert.equal(getStateRoot(), planted);
      assert.equal(fs.statSync(planted).mode & 0o777, 0o700);
    } finally {
      process.env = saved;
    }
  });

  it('needs a second Ctrl+C or Ctrl+D on an empty input to exit', () => {
    for (const key of ['\x03', '\x04']) {
      const ed = createInitialEditorState(false);
      let quits = 0;
      const press = () =>
        applyRawKeystrokeChunk(ed, key, {
          onSubmit: () => {},
          onQuit: () => {
            quits++;
          },
        });
      assert.deepEqual(press(), { needsPaint: true, quitting: false });
      assert.match(ed.statusFlash, /again to end the session/);
      ed.quitArmedUntil = 0; // the window passed
      press();
      assert.equal(quits, 0);
      press();
      assert.equal(quits, 1);
    }
  });

  it('handles fragmented Content-Length headers, rejects oversized frames, and bounds message history', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const transport = new JsonRpcStdioTransport(input, output);
    const received: unknown[] = [];
    transport.onMessage((req) => {
      received.push(req);
      transport.send({ jsonrpc: '2.0', id: req.id ?? null, result: { ok: true } });
    });
    transport.start();

    const chunks: string[] = [];
    output.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));

    const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const frame = `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`;
    // Deliver header split right in the middle of "Content-Length:"
    input.write(frame.slice(0, 8));
    await new Promise((r) => setTimeout(r, 15));
    input.write(frame.slice(8));
    await until(() => received.length === 1, 'fragmented Content-Length request');
    assert.equal(transport.getDetectedFraming(), 'content-length');
    assert.ok(chunks.join('').startsWith('Content-Length: '));

    // Oversized Content-Length header returns JSON-RPC Invalid Request (-32600) cleanly
    input.write('Content-Length: 99999999\r\n\r\n');
    await until(() => chunks.join('').includes('-32600'), 'oversized Content-Length rejection');
    input.end();

    // SessionStateStore caps retained messages in memory & messages.jsonl
    const store = new SessionStateStore({
      sessionId: 'core-cap-20',
      workspaceRoot: tmpRoot,
      tmuxSessionName: 't-cap',
      maxRetainedMessages: 12,
    });
    for (let i = 1; i <= 20; i++) {
      store.appendSystemNotice({ summary: `notice-${i}`, body: `body-${i}` });
    }
    const snap = store.getSnapshot();
    assert.equal(snap.recentMessages.length, 12);
    assert.equal(snap.recentMessages[0]!.summary, 'notice-9');
    assert.equal(snap.recentMessages.at(-1)!.summary, 'notice-20');
    const jsonlLines = fs
      .readFileSync(path.join(store.sessionDir, 'messages.jsonl'), 'utf8')
      .trim()
      .split('\n');
    assert.equal(jsonlLines.length, 12);
  });
});

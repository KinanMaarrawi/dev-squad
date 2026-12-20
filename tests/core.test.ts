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
import { runHookCli } from '../src/hooks/handler.js';
import { runMcpStdioServer } from '../src/mcp/server.js';
import { scanGitRadar } from '../src/shared/git-radar.js';
import {
  type AgentState,
  type BoardItem,
  type PeerMessage,
  type RelayState,
  type SessionSnapshot,
  type WakeRequest,
} from '../src/shared/protocol.js';

describe('dev-squad core: broker, relay, quota-shield, radar, MCP, and hooks', () => {
  let tmpRoot: string;
  let origStateDir: string | undefined;
  let origRuntimeDir: string | undefined;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsq-core-'));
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

      // Wait briefly for initial SSE connect frame
      await new Promise((r) => setTimeout(r, 60));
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

      await new Promise((r) => setTimeout(r, 60));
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

      await new Promise((r) => setTimeout(r, 120));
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
      await new Promise((r) => setTimeout(r, 80));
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
});

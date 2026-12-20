import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { brokerRequest } from '../src/broker/server.js';
import { launchSquadSession } from '../src/cli/bootstrap.js';
import { runDoctor } from '../src/cli/doctor.js';
import {
  installGlobalDevSquad,
  uninstallGlobalDevSquad,
} from '../src/cli/installer.js';
import { handleCockpitInput } from '../src/cockpit/commands.js';
import { renderCockpitFrame, stripAnsi } from '../src/cockpit/render.js';
import type { SessionSnapshot } from '../src/shared/protocol.js';
import { TmuxController } from '../src/tmux/controller.js';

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
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsq-e2e-'));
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

      // 1. Verify Web Flight Deck HTML & API over HTTP
      const webRes = await fetch(launched.webUrl!);
      assert.equal(webRes.status, 200);
      const html = await webRes.text();
      assert.ok(html.includes('DEV-SQUAD // FLIGHT DECK'));
      assert.ok(html.includes('Git Territory &amp; Collision Radar'));

      // 2. Trigger /split playbook via Web API -> dispatches to real tmux panes -> sim-core claims scope, posts contract, sends peer handoff -> auto-wakes sim-surface!
      const pbRes = await fetch(`${launched.webUrl}/playbook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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

      // 4. Verify ZERO files were written into the target repository!
      const repoEntries = fs
        .readdirSync(targetRepo)
        .filter((name) => name !== '.git');
      assert.deepEqual(repoEntries, ['index.ts']);
    } finally {
      tmux.killSession();
    }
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
  });
});

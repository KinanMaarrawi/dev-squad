#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brokerRequest } from '../broker/server.js';
import { getSessionsDir, resolveActiveSession } from '../shared/paths.js';
import type { SessionSnapshot, SquadLineup } from '../shared/protocol.js';
import { TmuxController } from '../tmux/controller.js';
import { launchSquadSession, runEmbeddedCockpitHost } from './bootstrap.js';
import { formatDoctorReport, runDoctor } from './doctor.js';
import {
  installGlobalDevSquad,
  uninstallGlobalDevSquad,
} from './installer.js';
import { runSimulatedAgent } from './sim-agent.js';

function printHelp(): void {
  console.log(`dev-squad — Multi-Agent tmux Cockpit, Broker, MCP Blackboard & Web Flight Deck

Usage:
  dev-squad [options]         Launch 3-pane squad in current repository (default: claude + agy)
  dev-squad twin [options]    Launch Twin-AGY squad (agy + agy — zero Claude tokens!)
  dev-squad demo [options]    Launch interactive Zero-Token Simulator squad (try everything free!)
  dev-squad status            Inspect active session status, claims, hops, radar & Web URL
  dev-squad attach            Re-attach to the active tmux squad session for this workspace
  dev-squad stop [--all]      Cleanly stop active dev-squad session(s)
  dev-squad install           Install ~/.local/bin/dev-squad and ~/.gemini/config/plugins/dev-squad
  dev-squad uninstall [--purge] Remove global CLI wrapper & plugin (--purge removes saved sessions/install dir)
  dev-squad doctor            Verify Node 22, tmux, claude, agy, socket paths & plugin setup

Launch Options:
  --twin, --twin-agy          Run two independent Antigravity (agy --no-server) panes (Core + Surface)
  --demo                      Run interactive zero-token simulated agents connected to the real Broker
  --conserve, --shield        Start with Quota-Shield ON (Claude only wakes on /review or @claude)
  --hops <n>                  Set auto-relay hop cap (default: 4)
  --web-port <port>           Pin localhost port for Flight Deck Web Mission Control (default: random)
  --no-web                    Disable localhost Web Mission Control HTTP server
  --no-attach, --detach       Start tmux session & broker in background without attaching
  --tmux-socket <name>        Run inside an isolated tmux -L <name> server
  -h, --help                  Show this help message
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && typeof args[i + 1] === 'string') {
      return args[i + 1];
    }
  }
  return undefined;
}

function hasFlag(args: string[], ...flags: string[]): boolean {
  return args.some((a) => flags.includes(a));
}

async function cmdStatus(workspaceRoot: string, sessionId?: string): Promise<number> {
  const active = resolveActiveSession({ workspaceRoot, sessionId });
  if (!active) {
    console.log('No active dev-squad session found for this workspace.');
    return 1;
  }

  const snap = await brokerRequest<SessionSnapshot>(
    active.socketPath,
    'GET',
    '/snapshot?radar=1',
  );
  console.log(`Session   : ${snap.sessionId} (${snap.tmuxSessionName})`);
  console.log(`Workspace : ${snap.workspaceRoot}`);
  console.log(`Lineup    : ${snap.lineup}`);
  if (snap.webUrl) {
    console.log(`Web Deck  : ${snap.webUrl}`);
  }
  console.log(
    `Relay     : ${snap.relay.enabled ? 'ENABLED' : 'PAUSED'} · hops ${snap.relay.hopCount}/${snap.relay.maxHops}${
      snap.relay.conserveClaude ? ' · QUOTA-SHIELD ON' : ''
    }${snap.relay.pausedReason ? ` (${snap.relay.pausedReason})` : ''}`,
  );
  for (const id of ['claude', 'gemini'] as const) {
    const a = snap.agents[id];
    const name = a.profile?.displayName ?? id;
    console.log(
      `Agent [${id}] : ${name} — ${a.status.toUpperCase()} · claims: ${
        a.claimedFiles.length > 0 ? a.claimedFiles.join(', ') : '(none)'
      }`,
    );
  }
  if (snap.radar) {
    console.log(
      `Git Radar : branch=${snap.radar.branch} · ${snap.radar.diffStat.summaryLine} · conflicts=${snap.radar.claimConflicts.length}`,
    );
  }
  console.log(`Blackboard: ${snap.board.length} item(s) · Messages: ${snap.recentMessages.length}`);
  return 0;
}

async function cmdStop(
  workspaceRoot: string,
  stopAll: boolean,
  tmuxSocketName?: string,
): Promise<number> {
  if (!stopAll) {
    const active = resolveActiveSession({ workspaceRoot });
    if (!active) {
      console.log('No active dev-squad session found for this workspace.');
      return 0;
    }
    const snap = await brokerRequest<SessionSnapshot>(
      active.socketPath,
      'GET',
      '/snapshot',
    ).catch(() => null);
    if (snap) {
      const tmux = new TmuxController(snap.tmuxSessionName, tmuxSocketName);
      tmux.killSession();
    }
    try {
      fs.unlinkSync(active.socketPath);
    } catch {
      // ignore
    }
    console.log(`✓ Stopped session ${active.sessionId}`);
    return 0;
  }

  const sessionsDir = getSessionsDir();
  if (!fs.existsSync(sessionsDir)) {
    console.log('No dev-squad sessions recorded.');
    return 0;
  }
  let stopped = 0;
  for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const resolved = resolveActiveSession({ sessionId: entry.name });
    if (!resolved) continue;
    const snap = await brokerRequest<SessionSnapshot>(
      resolved.socketPath,
      'GET',
      '/snapshot',
    ).catch(() => null);
    if (snap) {
      const tmux = new TmuxController(snap.tmuxSessionName, tmuxSocketName);
      tmux.killSession();
      stopped++;
    }
    try {
      fs.unlinkSync(resolved.socketPath);
    } catch {
      // ignore
    }
  }
  console.log(`✓ Stopped ${stopped} active dev-squad session(s).`);
  return 0;
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (hasFlag(argv, '-h', '--help', 'help')) {
    printHelp();
    return 0;
  }

  const first = argv[0];

  // Internal pane host: _cockpit
  if (first === '_cockpit') {
    const sessionId = getFlagValue(argv, '--session-id');
    const workspaceRoot = getFlagValue(argv, '--workspace') || process.cwd();
    const tmuxSessionName = getFlagValue(argv, '--tmux-session') || 'dev-squad';
    const lineupRaw = getFlagValue(argv, '--lineup');
    const lineup: SquadLineup =
      lineupRaw === 'twin-agy' || lineupRaw === 'demo' ? lineupRaw : 'claude+agy';
    const maxHops = Number(getFlagValue(argv, '--max-hops') || '4') || 4;
    const conserveClaude = hasFlag(argv, '--conserve', '--shield');
    const noWeb = hasFlag(argv, '--no-web');
    const webPortRaw = getFlagValue(argv, '--web-port');
    const enableWebPort: number | boolean = noWeb
      ? false
      : webPortRaw !== undefined
        ? Number(webPortRaw)
        : 0;
    const tmuxSocketName = getFlagValue(argv, '--tmux-socket');

    if (!sessionId) {
      console.error('Missing --session-id for _cockpit');
      return 1;
    }

    await runEmbeddedCockpitHost({
      sessionId,
      workspaceRoot,
      tmuxSessionName,
      lineup,
      maxHops,
      conserveClaude,
      enableWebPort,
      tmuxSocketName,
    });
    return 0;
  }

  // Internal simulated agent pane: _sim
  if (first === '_sim') {
    const agentArg = getFlagValue(argv, '--agent');
    const agent = agentArg === 'claude' ? 'claude' : 'gemini';
    const sessionId = getFlagValue(argv, '--session-id') || process.env.DEV_SQUAD_SESSION_ID;
    const socketPath = getFlagValue(argv, '--socket') || process.env.DEV_SQUAD_SOCKET;
    await runSimulatedAgent({
      agent,
      sessionId,
      socketPath,
      fastMode: hasFlag(argv, '--fast'),
    });
    return 0;
  }

  if (first === 'install') {
    const res = installGlobalDevSquad();
    console.log('✓ Installed dev-squad globally:');
    console.log(`  CLI wrapper : ${res.binWrapperPath} (pinned to ${res.nodeBinary})`);
    console.log(`  AGY plugin  : ${res.pluginDir}`);
    console.log(`  AGY config  : ${res.geminiConfigPath}`);
    return 0;
  }

  if (first === 'uninstall') {
    const purge = hasFlag(argv, '--purge');
    const res = uninstallGlobalDevSquad({ purgeState: purge });
    console.log('✓ Uninstalled dev-squad global hooks & wrapper:');
    console.log(`  CLI wrapper removed : ${res.removedWrapper}`);
    console.log(`  AGY plugin removed  : ${res.removedPlugin}`);
    if (res.purgedDirs.length > 0) {
      console.log(`  Purged directories  : ${res.purgedDirs.join(', ')}`);
    }
    return 0;
  }

  if (first === 'doctor') {
    const report = runDoctor();
    console.log(formatDoctorReport(report));
    return report.ok ? 0 : 1;
  }

  if (first === 'status') {
    return cmdStatus(process.cwd(), getFlagValue(argv, '--session'));
  }

  if (first === 'attach') {
    const active = resolveActiveSession({ workspaceRoot: process.cwd() });
    if (!active) {
      console.error('No active dev-squad session found for this workspace.');
      return 1;
    }
    const snap = await brokerRequest<SessionSnapshot>(
      active.socketPath,
      'GET',
      '/snapshot',
    );
    const tmux = new TmuxController(
      snap.tmuxSessionName,
      getFlagValue(argv, '--tmux-socket'),
    );
    if (snap.webUrl) {
      console.log(`◆ Flight Deck Web Mission Control: ${snap.webUrl}`);
    }
    return tmux.attachInteractive();
  }

  if (first === 'stop') {
    return cmdStop(
      process.cwd(),
      hasFlag(argv, '--all'),
      getFlagValue(argv, '--tmux-socket'),
    );
  }

  // Launch modes: default, `twin`, `demo`, or flags
  let lineup: SquadLineup = 'claude+agy';
  if (first === 'twin' || hasFlag(argv, '--twin', '--twin-agy')) {
    lineup = 'twin-agy';
  } else if (first === 'demo' || hasFlag(argv, '--demo')) {
    lineup = 'demo';
  }

  const hopsFlag = getFlagValue(argv, '--hops');
  const maxHops = hopsFlag ? Math.max(1, Number(hopsFlag) || 4) : 4;
  const conserveClaude = hasFlag(argv, '--conserve', '--shield');
  const enableWeb = !hasFlag(argv, '--no-web');
  const webPortFlag = getFlagValue(argv, '--web-port');
  const webPort = webPortFlag !== undefined ? Number(webPortFlag) : undefined;
  const attach = !hasFlag(argv, '--no-attach', '--detach');
  const tmuxSocketName = getFlagValue(argv, '--tmux-socket');

  const launched = await launchSquadSession({
    workspaceRoot: process.cwd(),
    lineup,
    maxHops,
    conserveClaude,
    enableWeb,
    webPort,
    attach,
    tmuxSocketName,
  });

  if (!attach) {
    console.log(`✓ Launched detached dev-squad session: ${launched.sessionId}`);
    console.log(`  tmux session : ${launched.tmuxSessionName}`);
    console.log(`  lineup       : ${launched.lineup}`);
    console.log(`  socket       : ${launched.socketPath}`);
    if (launched.webUrl) {
      console.log(`  Web Deck     : ${launched.webUrl}`);
    }
  }

  return 0;
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const argPath = fs.realpathSync(process.argv[1]);
    return selfPath === argPath;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(
        `\x1b[31m[dev-squad error]\x1b[0m ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 1;
    },
  );
}

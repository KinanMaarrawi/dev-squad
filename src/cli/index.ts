#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brokerRequest } from '../broker/server.js';
import {
  getBrokerSocketPath,
  getSessionsDir,
  resolveActiveSession,
} from '../shared/paths.js';
import {
  DEFAULT_LINEUP,
  LINEUPS,
  type SessionSnapshot,
  type SquadLineup,
  parseLineup,
} from '../shared/protocol.js';
import { TmuxController } from '../tmux/controller.js';
import { launchSquadSession, runEmbeddedCockpitHost } from './bootstrap.js';
import { formatDoctorReport, openLocalLauncher, runDoctor } from './doctor.js';
import {
  installGlobalDevSquad,
  resolveDistRoot,
  uninstallGlobalDevSquad,
} from './installer.js';
import { runSimulatedAgent } from './sim-agent.js';

function readPackageVersion(): string {
  const distRoot = resolveDistRoot();
  for (const rel of ['../../package.json', '../package.json']) {
    try {
      const candidate = path.resolve(distRoot, rel);
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
        version?: unknown;
      };
      if (typeof pkg.version === 'string' && pkg.version) {
        return pkg.version;
      }
    } catch {
      // try next candidate
    }
  }
  return 'unknown';
}

function printHelp(): void {
  console.log(`dev-squad — Multi-Agent tmux Cockpit, Broker, MCP Blackboard & Web Flight Deck

Usage:
  dev-squad [options]         Launch 3-pane squad in current repository (default: claude + agy)
  dev-squad twin [options]    Launch Twin-AGY squad (agy + agy)
  dev-squad demo [options]    Launch local simulated squad for offline testing
  dev-squad web [--no-open]   Open Web Flight Deck with a fresh single-use sign-in link
  dev-squad status            Inspect active session status, claims, queue, hops & radar
  dev-squad attach            Re-attach to the active tmux squad session for this workspace
  dev-squad exit [--all]      End the active dev-squad session(s) (alias: stop)
  dev-squad install           Install ~/.local/bin/dev-squad and ~/.gemini/config/plugins/dev-squad
  dev-squad uninstall [--purge] Remove global CLI wrapper & plugin (--purge removes saved sessions/install dir)
  dev-squad doctor            Verify Node 22, tmux, claude, agy, socket paths & plugin setup

Launch Options:
  --twin, --twin-agy          Run two independent Antigravity (agy --no-server) panes (Core + Surface)
  --lineup <name>             Pick a lineup by name: claude+agy (default), twin-agy, demo
  --demo                      Run local simulated agents connected to the real Broker
  --conserve, --shield        Start with Quota-Shield ON (Claude only wakes on /review or @claude)
  --hops <n>                  Set auto-relay hop cap (default: 4)
  --web-port <port>           Pin localhost port for Flight Deck Web Mission Control (default: random)
  --no-web                    Disable localhost Web Mission Control HTTP server
  --no-attach, --detach       Start tmux session & broker in background without attaching
  --tmux-socket <name>        Run inside an isolated tmux -L <name> server
  -v, --version               Print dev-squad version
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

  let snap: SessionSnapshot;
  try {
    snap = await brokerRequest<SessionSnapshot>(
      active.socketPath,
      'GET',
      '/snapshot?radar=1',
    );
  } catch (err) {
    console.error(
      `Session ${active.sessionId} broker socket is unresponsive (${
        err instanceof Error ? err.message : String(err)
      }). Run \`dev-squad stop\` to clean up.`,
    );
    return 1;
  }
  console.log(`Session   : ${snap.sessionId} (${snap.tmuxSessionName})`);
  console.log(`Workspace : ${snap.workspaceRoot}`);
  console.log(`Lineup    : ${snap.lineup}`);
  if (snap.webUrl) {
    console.log(
      `Web Deck  : enabled (run \`dev-squad web\` for a fresh sign-in link)`,
    );
  }
  console.log(
    `Relay     : ${snap.relay.enabled ? 'ENABLED' : 'PAUSED'} · hops ${snap.relay.hopCount}/${snap.relay.maxHops}${
      snap.relay.conserveClaude ? ' · QUOTA-SHIELD ON' : ''
    }${snap.relay.pausedReason ? ` (${snap.relay.pausedReason})` : ''}`,
  );
  for (const id of ['claude', 'gemini'] as const) {
    const a = snap.agents[id];
    const name = a.profile?.displayName ?? id;
    const reason = a.statusReason ? ` (${a.statusReason})` : '';
    console.log(
      `Agent [${id}] : ${name} — ${a.status.toUpperCase()}${reason} · claims: ${
        a.claimedFiles.length > 0 ? a.claimedFiles.join(', ') : '(none)'
      }`,
    );
  }
  const qLen = snap.queuedPrompts?.length ?? 0;
  if (qLen > 0) {
    console.log(`Queue     : ${qLen} pending prompt(s)`);
  }
  if (snap.radar) {
    console.log(
      `Git Radar : branch=${snap.radar.branch} · ${snap.radar.diffStat.summaryLine} · conflicts=${snap.radar.claimConflicts.length}`,
    );
  }
  console.log(`Blackboard: ${snap.board.length} item(s) · Messages: ${snap.recentMessages.length}`);
  return 0;
}

interface RecordedSessionMeta {
  sessionId: string;
  sessionDir: string;
  socketPath: string;
  workspaceRoot?: string;
  tmuxSessionName?: string;
  tmuxSocketName?: string;
  createdAtMs: number;
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function readRecordedTmuxSocket(sessionDir: string): string | undefined {
  const panesFile = path.join(sessionDir, 'panes.json');
  if (!fs.existsSync(panesFile)) return undefined;
  try {
    const panesRaw = JSON.parse(fs.readFileSync(panesFile, 'utf8')) as {
      tmuxSocketName?: unknown;
    };
    if (
      typeof panesRaw.tmuxSocketName === 'string' &&
      panesRaw.tmuxSocketName
    ) {
      return panesRaw.tmuxSocketName;
    }
  } catch {
    // ignore unreadable panes.json
  }
  return undefined;
}

function listRecordedSessions(): RecordedSessionMeta[] {
  const sessionsDir = getSessionsDir();
  if (!fs.existsSync(sessionsDir)) return [];
  const out: RecordedSessionMeta[] = [];
  for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sessionDir = path.join(sessionsDir, entry.name);
    const sessionFile = path.join(sessionDir, 'session.json');
    if (!fs.existsSync(sessionFile)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as {
        sessionId?: string;
        workspaceRoot?: string;
        tmuxSessionName?: string;
        createdAt?: string;
      };
      const tmuxSocketName = readRecordedTmuxSocket(sessionDir);
      const sessionId = raw.sessionId || entry.name;
      out.push({
        sessionId,
        sessionDir,
        socketPath: getBrokerSocketPath(sessionId),
        workspaceRoot: raw.workspaceRoot,
        tmuxSessionName: raw.tmuxSessionName,
        tmuxSocketName,
        createdAtMs: raw.createdAt ? Date.parse(raw.createdAt) || 0 : 0,
      });
    } catch {
      continue;
    }
  }
  out.sort((a, b) => b.createdAtMs - a.createdAtMs);
  return out;
}

/** Agents outlive a crashed Cockpit: find their tmux session without asking the broker. */
function findSurvivingTmux(
  workspaceRoot: string,
  tmuxSocketName?: string,
  sessionId?: string,
): TmuxController | undefined {
  const root = safeRealpath(workspaceRoot);
  for (const meta of listRecordedSessions()) {
    if (sessionId ? meta.sessionId !== sessionId : !meta.workspaceRoot) continue;
    if (!sessionId && safeRealpath(meta.workspaceRoot!) !== root) continue;
    if (!meta.tmuxSessionName) continue;
    const tmux = new TmuxController(meta.tmuxSessionName, tmuxSocketName ?? meta.tmuxSocketName);
    if (tmux.hasSession()) return tmux;
  }
  return undefined;
}

function attachWithoutBroker(tmux: TmuxController): number {
  console.error(
    '\x1b[33m⚠ The Cockpit has stopped, but your agents are still running.\x1b[0m Messages between them, the queue and the web dashboard are off. Finish up in their panes, then run `dev-squad exit` and start a new session.',
  );
  return tmux.attachInteractive();
}

async function stopSingleRecordedSession(
  meta: RecordedSessionMeta,
  explicitTmuxSocket?: string,
): Promise<{ stopped: boolean; failed: boolean }> {
  const effectiveTmuxSocket = explicitTmuxSocket ?? meta.tmuxSocketName;
  let tmuxSessionName = meta.tmuxSessionName;
  const socketExists = fs.existsSync(meta.socketPath);

  if (!tmuxSessionName && socketExists) {
    const snap = await brokerRequest<SessionSnapshot>(
      meta.socketPath,
      'GET',
      '/snapshot',
      undefined,
      1000,
    ).catch(() => null);
    tmuxSessionName = snap?.tmuxSessionName;
  }

  let hadLiveTmux = false;
  let failed = false;
  if (tmuxSessionName) {
    const tmux = new TmuxController(tmuxSessionName, effectiveTmuxSocket);
    hadLiveTmux = tmux.hasSession();
    if (hadLiveTmux) {
      tmux.killSession();
      if (tmux.hasSession()) {
        console.error(
          `Failed to terminate tmux session "${tmuxSessionName}" for ${meta.sessionId}.`,
        );
        failed = true;
      }
    }
  }

  let removedSocket = false;
  if (fs.existsSync(meta.socketPath)) {
    try {
      fs.unlinkSync(meta.socketPath);
      removedSocket = true;
    } catch {
      // ignore
    }
  }

  return {
    stopped: (hadLiveTmux && !failed) || removedSocket,
    failed,
  };
}

async function cmdStop(
  workspaceRoot: string,
  stopAll: boolean,
  tmuxSocketName?: string,
): Promise<number> {
  const recorded = listRecordedSessions();

  if (!stopAll) {
    const targetRoot = safeRealpath(workspaceRoot);
    const matching = recorded.filter(
      (m) => m.workspaceRoot && safeRealpath(m.workspaceRoot) === targetRoot,
    );

    for (const candidate of matching) {
      const effectiveSocket = tmuxSocketName ?? candidate.tmuxSocketName;
      const hasTmux = candidate.tmuxSessionName
        ? new TmuxController(candidate.tmuxSessionName, effectiveSocket).hasSession()
        : false;
      const hasSock = fs.existsSync(candidate.socketPath);
      if (!hasTmux && !hasSock) continue;

      const res = await stopSingleRecordedSession(candidate, tmuxSocketName);
      if (res.failed) return 1;
      console.log(`✓ Stopped session ${candidate.sessionId}`);
      return 0;
    }

    const active = resolveActiveSession({ workspaceRoot });
    if (!active) {
      console.log('No active dev-squad session found for this workspace.');
      return 0;
    }
    const res = await stopSingleRecordedSession(
      {
        sessionId: active.sessionId,
        sessionDir: active.sessionDir,
        socketPath: active.socketPath,
        createdAtMs: 0,
      },
      tmuxSocketName,
    );
    if (res.failed) return 1;
    console.log(`✓ Stopped session ${active.sessionId}`);
    return 0;
  }

  if (recorded.length === 0) {
    console.log('No dev-squad sessions recorded.');
    return 0;
  }

  let stopped = 0;
  let anyFailed = false;
  for (const meta of recorded) {
    const res = await stopSingleRecordedSession(meta, tmuxSocketName);
    if (res.stopped) stopped++;
    if (res.failed) anyFailed = true;
  }
  console.log(`✓ Stopped ${stopped} active dev-squad session(s).`);
  return anyFailed ? 1 : 0;
}

const KNOWN_SUBCOMMANDS = new Set([
  'twin',
  'demo',
  'web',
  'status',
  'attach',
  'exit',
  'stop',
  'install',
  'uninstall',
  'doctor',
  'version',
  '_cockpit',
  '_sim',
]);

const LAUNCH_VALUE_FLAGS = new Set(['--lineup', '--hops', '--web-port', '--tmux-socket']);
const LAUNCH_BOOL_FLAGS = new Set([
  '--twin',
  '--twin-agy',
  '--demo',
  '--conserve',
  '--shield',
  '--no-web',
  '--no-attach',
  '--detach',
]);

function validatePublicArgs(
  argv: string[],
  valueFlags: Set<string>,
  boolFlags: Set<string>,
  allowFirstSubcommand?: string,
): string | null {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (i === 0 && allowFirstSubcommand && token === allowFirstSubcommand) {
      continue;
    }
    if (valueFlags.has(token)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        return `Flag ${token} requires a value.`;
      }
      i++;
      continue;
    }
    if (boolFlags.has(token)) {
      continue;
    }
    if (token.startsWith('-')) {
      return `Unknown option "${token}". Run \`dev-squad --help\` for usage.`;
    }
    return `Unknown command or unexpected argument "${token}". Run \`dev-squad --help\` for usage.`;
  }
  return null;
}

function parsePortFlag(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return null;
  return n;
}

function parseHopsFlag(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 50) return null;
  return n;
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (hasFlag(argv, '-h', '--help', 'help')) {
    printHelp();
    return 0;
  }

  if (hasFlag(argv, '-v', '--version') || argv[0] === 'version') {
    console.log(`dev-squad v${readPackageVersion()}`);
    return 0;
  }

  const first = argv[0];
  if (first !== undefined && !first.startsWith('-') && !KNOWN_SUBCOMMANDS.has(first)) {
    console.error(
      `Unknown command "${first}". Run \`dev-squad --help\` for available commands.`,
    );
    return 1;
  }

  // Internal pane host: _cockpit
  if (first === '_cockpit') {
    const sessionId = getFlagValue(argv, '--session-id');
    const workspaceRoot = getFlagValue(argv, '--workspace') || process.cwd();
    const tmuxSessionName = getFlagValue(argv, '--tmux-session') || 'dev-squad';
    const lineupRaw = getFlagValue(argv, '--lineup');
    const lineup = parseLineup(lineupRaw) ?? DEFAULT_LINEUP;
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
    const argErr = validatePublicArgs(argv, new Set(), new Set(), 'install');
    if (argErr) {
      console.error(argErr);
      return 1;
    }
    const res = installGlobalDevSquad();
    console.log('✓ Installed dev-squad globally:');
    console.log(`  CLI wrapper : ${res.binWrapperPath} (pinned to ${res.nodeBinary})`);
    console.log(`  AGY plugin  : ${res.pluginDir}`);
    console.log(`  AGY config  : ${res.geminiConfigPath}`);
    return 0;
  }

  if (first === 'uninstall') {
    const argErr = validatePublicArgs(
      argv,
      new Set(),
      new Set(['--purge']),
      'uninstall',
    );
    if (argErr) {
      console.error(argErr);
      return 1;
    }
    const purge = hasFlag(argv, '--purge');
    const res = uninstallGlobalDevSquad({ purgeState: purge });
    console.log('✓ Uninstalled dev-squad global hooks & wrapper:');
    console.log(`  CLI wrapper removed : ${res.removedWrapper}`);
    console.log(`  AGY plugin removed  : ${res.removedPlugin}`);
    if (res.purgedDirs.length > 0) {
      console.log(`  Purged directories  : ${res.purgedDirs.join(', ')}`);
    }
    if (res.skippedDirs && res.skippedDirs.length > 0) {
      console.log(
        `  Preserved git/custom directories (not purged): ${res.skippedDirs.join(', ')}`,
      );
    }
    return 0;
  }

  if (first === 'doctor') {
    const argErr = validatePublicArgs(argv, new Set(), new Set(), 'doctor');
    if (argErr) {
      console.error(argErr);
      return 1;
    }
    const report = runDoctor();
    console.log(formatDoctorReport(report));
    return report.ok ? 0 : 1;
  }

  if (first === 'status') {
    const argErr = validatePublicArgs(
      argv,
      new Set(['--session']),
      new Set(),
      'status',
    );
    if (argErr) {
      console.error(argErr);
      return 1;
    }
    return cmdStatus(process.cwd(), getFlagValue(argv, '--session'));
  }

  if (first === 'web') {
    const argErr = validatePublicArgs(
      argv,
      new Set(['--session']),
      new Set(['--no-open', '--print']),
      'web',
    );
    if (argErr) {
      console.error(argErr);
      return 1;
    }
    const active = resolveActiveSession({
      workspaceRoot: process.cwd(),
      sessionId: getFlagValue(argv, '--session'),
    });
    if (!active) {
      console.error('No active dev-squad session found for this workspace.');
      return 1;
    }
    let snap: SessionSnapshot;
    try {
      snap = await brokerRequest<SessionSnapshot>(
        active.socketPath,
        'GET',
        '/snapshot',
      );
    } catch (err) {
      console.error(
        `Session ${active.sessionId} broker socket is unresponsive (${
          err instanceof Error ? err.message : String(err)
        }). Run \`dev-squad stop\` to clean up.`,
      );
      return 1;
    }
    if (!snap.webUrl) {
      console.error(
        'Web Flight Deck is disabled for this session (launched with --no-web).',
      );
      return 1;
    }
    const login = await brokerRequest<{
      url: string;
      expiresAt: string;
      launcherPath: string;
    }>(active.socketPath, 'GET', '/web/login-url');

    const skipOpen = hasFlag(argv, '--no-open', '--print');
    const opened = skipOpen ? false : openLocalLauncher(login.launcherPath);
    if (opened) {
      console.log('✓ Opened Flight Deck via private local launcher.');
    }
    console.log(
      `◆ Flight Deck sign-in link (single-use, expires in 5m):\n  ${login.url}`,
    );
    return 0;
  }

  if (first === 'attach') {
    const argErr = validatePublicArgs(
      argv,
      new Set(['--tmux-socket']),
      new Set(),
      'attach',
    );
    if (argErr) {
      console.error(argErr);
      return 1;
    }
    const active = resolveActiveSession({ workspaceRoot: process.cwd() });
    if (!active) {
      const survivor = findSurvivingTmux(process.cwd(), getFlagValue(argv, '--tmux-socket'));
      if (survivor) return attachWithoutBroker(survivor);
      console.error('No active dev-squad session found for this workspace.');
      return 1;
    }
    let snap: SessionSnapshot;
    try {
      snap = await brokerRequest<SessionSnapshot>(
        active.socketPath,
        'GET',
        '/snapshot',
      );
    } catch (err) {
      const survivor = findSurvivingTmux(
        process.cwd(),
        getFlagValue(argv, '--tmux-socket'),
        active.sessionId,
      );
      if (survivor) return attachWithoutBroker(survivor);
      console.error(
        `Session ${active.sessionId} broker socket is unresponsive (${
          err instanceof Error ? err.message : String(err)
        }). Run \`dev-squad stop\` to clean up.`,
      );
      return 1;
    }
    const effectiveTmuxSocket =
      getFlagValue(argv, '--tmux-socket') ??
      readRecordedTmuxSocket(active.sessionDir);
    const tmux = new TmuxController(snap.tmuxSessionName, effectiveTmuxSocket);
    if (snap.webUrl) {
      const login = await brokerRequest<{ url: string }>(
        active.socketPath,
        'GET',
        '/web/login-url',
      ).catch(() => null);
      if (login?.url) {
        console.log(`◆ Flight Deck sign-in link (single-use, 5m): ${login.url}`);
      }
    }
    return tmux.attachInteractive();
  }

  if (first === 'exit' || first === 'stop') {
    const argErr = validatePublicArgs(
      argv,
      new Set(['--tmux-socket']),
      new Set(['--all']),
      first,
    );
    if (argErr) {
      console.error(argErr);
      return 1;
    }
    return cmdStop(
      process.cwd(),
      hasFlag(argv, '--all'),
      getFlagValue(argv, '--tmux-socket'),
    );
  }

  // Launch modes: default, `twin`, `demo`, or flags
  const launchSubcmd = first === 'twin' || first === 'demo' ? first : undefined;
  const launchArgErr = validatePublicArgs(
    argv,
    LAUNCH_VALUE_FLAGS,
    LAUNCH_BOOL_FLAGS,
    launchSubcmd,
  );
  if (launchArgErr) {
    console.error(launchArgErr);
    return 1;
  }

  const lineupFlag = getFlagValue(argv, '--lineup');
  const namedLineup = parseLineup(lineupFlag);
  if (lineupFlag !== undefined && !namedLineup) {
    console.error(
      `Unknown lineup "${lineupFlag}". Available: ${Object.keys(LINEUPS).join(', ')}.`,
    );
    return 1;
  }
  let lineup: SquadLineup = namedLineup ?? DEFAULT_LINEUP;
  if (first === 'twin' || hasFlag(argv, '--twin', '--twin-agy')) {
    lineup = 'twin-agy';
  } else if (first === 'demo' || hasFlag(argv, '--demo')) {
    lineup = 'demo';
  }

  const hopsFlag = getFlagValue(argv, '--hops');
  let maxHops = 4;
  if (hopsFlag !== undefined) {
    const parsedHops = parseHopsFlag(hopsFlag);
    if (parsedHops === null) {
      console.error(`Invalid --hops value "${hopsFlag}". Expected integer 1-50.`);
      return 1;
    }
    maxHops = parsedHops;
  }

  const conserveClaude = hasFlag(argv, '--conserve', '--shield');
  const enableWeb = !hasFlag(argv, '--no-web');
  const webPortFlag = getFlagValue(argv, '--web-port');
  let webPort: number | undefined;
  if (webPortFlag !== undefined) {
    if (!enableWeb) {
      console.error('Cannot combine --web-port with --no-web.');
      return 1;
    }
    const parsedPort = parsePortFlag(webPortFlag);
    if (parsedPort === null) {
      console.error(
        `Invalid --web-port value "${webPortFlag}". Expected integer 0-65535.`,
      );
      return 1;
    }
    webPort = parsedPort;
  }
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
    if (launched.webLoginUrl) {
      console.log(`  Web Sign-In  : ${launched.webLoginUrl} (single-use, 5m)`);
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

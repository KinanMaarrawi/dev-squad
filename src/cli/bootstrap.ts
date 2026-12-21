import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brokerRequest, startBrokerServer } from '../broker/server.js';
import { runCockpitApp } from '../cockpit/app.js';
import { buildClaudeHookSettings } from '../hooks/claude-settings.js';
import {
  getBrokerSocketPath,
  getSessionDir,
  resolveActiveSession,
} from '../shared/paths.js';
import { executePlaybook } from '../shared/playbooks.js';
import {
  type AgentId,
  type DispatchTarget,
  type SquadLineup,
  type WakeResult,
  buildDualAgentPrompt,
  getLineupProfiles,
} from '../shared/protocol.js';
import { TmuxController, buildTmuxEnv } from '../tmux/controller.js';
import { injectPromptIntoPane, probePane } from '../tmux/injector.js';
import { renderMissionControlHtml } from '../web/mission-control.js';
import { locateBinary } from './doctor.js';
import {
  installGlobalDevSquad,
  resolveDistRoot,
  resolvePinnedNodeBinary,
} from './installer.js';

export interface LaunchOptions {
  workspaceRoot: string;
  lineup: SquadLineup;
  maxHops: number;
  conserveClaude: boolean;
  enableWeb: boolean;
  webPort?: number;
  attach: boolean;
  tmuxSocketName?: string;
  leftCmdOverride?: string;
  rightCmdOverride?: string;
}

export interface LaunchedSessionInfo {
  sessionId: string;
  tmuxSessionName: string;
  socketPath: string;
  webUrl?: string;
  webLoginUrl?: string;
  lineup: SquadLineup;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function slugifyRepoName(workspaceRoot: string): string {
  const base = path.basename(workspaceRoot) || 'repo';
  return base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'repo';
}

function writeClaudeSessionConfigs(opts: {
  sessionId: string;
  socketPath: string;
  workspaceRoot: string;
  lineup: SquadLineup;
  nodeBin: string;
  distRoot: string;
  claudeVersion?: string;
}): {
  mcpConfigPath: string;
  settingsPath: string;
  systemPromptPath: string;
} {
  const sessionDir = getSessionDir(opts.sessionId);
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });

  const mcpEntry = path.join(opts.distRoot, 'mcp', 'server.js');
  const hookEntry = path.join(opts.distRoot, 'hooks', 'handler.js');

  const mcpConfigPath = path.join(sessionDir, 'claude-mcp.json');
  fs.writeFileSync(
    mcpConfigPath,
    `${JSON.stringify(
      {
        mcpServers: {
          'dev-squad': {
            command: opts.nodeBin,
            args: [mcpEntry, '--agent', 'claude'],
            env: {
              DEV_SQUAD_SESSION_ID: opts.sessionId,
              DEV_SQUAD_SOCKET: opts.socketPath,
              DEV_SQUAD_AGENT: 'claude',
              DEV_SQUAD_LINEUP: opts.lineup,
            },
          },
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  const hookCmdBase = `${shellQuote(opts.nodeBin)} ${shellQuote(hookEntry)} --platform claude`;
  const settingsPath = path.join(sessionDir, 'claude-settings.json');
  fs.writeFileSync(
    settingsPath,
    `${JSON.stringify(
      buildClaudeHookSettings(hookCmdBase, opts.claudeVersion),
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  const systemPromptPath = path.join(sessionDir, 'claude-system-prompt.md');
  fs.writeFileSync(
    systemPromptPath,
    `${buildDualAgentPrompt('claude', opts.workspaceRoot, opts.lineup)}\n`,
    { mode: 0o600 },
  );

  return { mcpConfigPath, settingsPath, systemPromptPath };
}

function wrapWithSocketWaitAndEnv(
  envVars: Record<string, string>,
  socketPath: string,
  innerCommand: string,
): string {
  const exports = Object.entries(envVars)
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(' ');
  const waitLoop = `i=0; while [ ! -S ${shellQuote(socketPath)} ] && [ $i -lt 40 ]; do sleep 0.05; i=$((i+1)); done`;
  return `export ${exports}; ${waitLoop}; exec ${innerCommand}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function launchSquadSession(
  options: LaunchOptions,
): Promise<LaunchedSessionInfo> {
  const workspaceRoot = fs.realpathSync(options.workspaceRoot);
  const existing = resolveActiveSession({ workspaceRoot });
  if (existing) {
    console.error(
      `\x1b[33m⚠ Note:\x1b[0m session ${existing.sessionId} is already active in this workspace (use \`dev-squad attach\` or \`dev-squad stop\`).`,
    );
  }

  const shortId = crypto.randomBytes(4).toString('hex');
  const sessionId = `sq-${shortId}`;
  const repoSlug = slugifyRepoName(workspaceRoot);
  const tmuxSessionName = `dev-squad-${repoSlug}-${shortId}`;
  const socketPath = getBrokerSocketPath(sessionId);

  const nodeBin = resolvePinnedNodeBinary();
  const distRoot = resolveDistRoot();
  const cliEntry = path.join(distRoot, 'cli', 'index.js');

  // Ensure Antigravity plugin is installed and up to date when launching real agy panes
  if (options.lineup === 'claude+agy' || options.lineup === 'twin-agy') {
    const pluginDir = path.join(
      os.homedir(),
      '.gemini',
      'config',
      'plugins',
      'dev-squad',
    );
    const agyPluginJson = path.join(pluginDir, 'plugin.json');
    const agyMcpJson = path.join(pluginDir, 'mcp_config.json');
    let needsInstall = !fs.existsSync(agyPluginJson) || !fs.existsSync(agyMcpJson);
    if (!needsInstall) {
      try {
        const mcpRaw = JSON.parse(fs.readFileSync(agyMcpJson, 'utf8')) as {
          mcpServers?: { 'dev-squad'?: { command?: string; args?: string[] } };
        };
        const srv = mcpRaw.mcpServers?.['dev-squad'];
        if (
          !srv?.command ||
          !fs.existsSync(srv.command) ||
          !srv.args?.[0] ||
          !fs.existsSync(srv.args[0])
        ) {
          needsInstall = true;
        }
      } catch {
        needsInstall = true;
      }
    }
    if (needsInstall && !options.leftCmdOverride && !options.rightCmdOverride) {
      installGlobalDevSquad({ distRoot, nodeBinary: nodeBin });
    }
  }

  const baseEnv: Record<string, string> = {
    DEV_SQUAD_SESSION_ID: sessionId,
    DEV_SQUAD_SOCKET: socketPath,
    DEV_SQUAD_LINEUP: options.lineup,
    ...(process.env.DEV_SQUAD_STATE_DIR
      ? { DEV_SQUAD_STATE_DIR: process.env.DEV_SQUAD_STATE_DIR }
      : {}),
    ...(process.env.DEV_SQUAD_RUNTIME_DIR
      ? { DEV_SQUAD_RUNTIME_DIR: process.env.DEV_SQUAD_RUNTIME_DIR }
      : {}),
    ...(process.env.DEV_SQUAD_SIM_FAST
      ? { DEV_SQUAD_SIM_FAST: process.env.DEV_SQUAD_SIM_FAST }
      : {}),
  };

  let leftExec: string;
  let rightExec: string;

  if (options.leftCmdOverride && options.rightCmdOverride) {
    leftExec = options.leftCmdOverride;
    rightExec = options.rightCmdOverride;
  } else if (options.lineup === 'demo') {
    leftExec = `${shellQuote(nodeBin)} ${shellQuote(cliEntry)} _sim --agent claude --session-id ${shellQuote(sessionId)}`;
    rightExec = `${shellQuote(nodeBin)} ${shellQuote(cliEntry)} _sim --agent gemini --session-id ${shellQuote(sessionId)}`;
  } else if (options.lineup === 'twin-agy') {
    const agyLoc = locateBinary('agy');
    if (!agyLoc.found || !agyLoc.path) {
      throw new Error(
        'Antigravity (`agy`) binary not found. Run `dev-squad demo` for simulated mode.',
      );
    }
    leftExec = `${shellQuote(agyLoc.path)} --no-server`;
    rightExec = `${shellQuote(agyLoc.path)} --no-server`;
  } else {
    // claude+agy
    const claudeLoc = locateBinary('claude');
    const agyLoc = locateBinary('agy');
    if (!claudeLoc.found || !claudeLoc.path) {
      throw new Error(
        'Claude Code (`claude`) binary not found. Tip: run `dev-squad twin` for Twin-AGY mode or `dev-squad demo`!',
      );
    }
    if (!agyLoc.found || !agyLoc.path) {
      throw new Error(
        'Antigravity (`agy`) binary not found. Run `dev-squad demo` for simulated mode.',
      );
    }

    let claudeVersion: string | undefined;
    try {
      const verRes = spawnSync(claudeLoc.path, ['--version'], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (verRes.status === 0 && verRes.stdout) {
        claudeVersion = verRes.stdout.trim();
      }
    } catch {
      claudeVersion = undefined;
    }

    const claudeCfg = writeClaudeSessionConfigs({
      sessionId,
      socketPath,
      workspaceRoot,
      lineup: options.lineup,
      nodeBin,
      distRoot,
      claudeVersion,
    });

    leftExec = [
      shellQuote(claudeLoc.path),
      '--mcp-config',
      shellQuote(claudeCfg.mcpConfigPath),
      '--settings',
      shellQuote(claudeCfg.settingsPath),
      '--append-system-prompt-file',
      shellQuote(claudeCfg.systemPromptPath),
    ].join(' ');
    rightExec = `${shellQuote(agyLoc.path)} --no-server`;
  }

  const leftCommand = wrapWithSocketWaitAndEnv(
    { ...baseEnv, DEV_SQUAD_AGENT: 'claude' },
    socketPath,
    leftExec,
  );
  const rightCommand = wrapWithSocketWaitAndEnv(
    { ...baseEnv, DEV_SQUAD_AGENT: 'gemini' },
    socketPath,
    rightExec,
  );

  const profiles = getLineupProfiles(options.lineup);

  const cockpitArgs = [
    shellQuote(nodeBin),
    shellQuote(cliEntry),
    '_cockpit',
    '--session-id',
    shellQuote(sessionId),
    '--workspace',
    shellQuote(workspaceRoot),
    '--tmux-session',
    shellQuote(tmuxSessionName),
    '--lineup',
    shellQuote(options.lineup),
    '--max-hops',
    String(options.maxHops),
    ...(options.conserveClaude ? ['--conserve'] : []),
    ...(options.enableWeb
      ? [
          '--web-port',
          String(options.webPort !== undefined ? options.webPort : 0),
        ]
      : ['--no-web']),
    ...(options.tmuxSocketName
      ? ['--tmux-socket', shellQuote(options.tmuxSocketName)]
      : []),
  ].join(' ');

  const cockpitEnvExports = Object.entries(baseEnv)
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(' ');

  const tmux = new TmuxController(tmuxSessionName, options.tmuxSocketName);
  const panes = tmux.createThreePaneLayout({
    sessionName: tmuxSessionName,
    workspaceRoot,
    leftCommand,
    rightCommand,
    cockpitCommand: `export ${cockpitEnvExports}; exec ${cockpitArgs}`,
    leftTitle: `[${profiles.claude.badge}] ${profiles.claude.displayName} — ${profiles.claude.roleTitle}`,
    rightTitle: `[${profiles.gemini.badge}] ${profiles.gemini.displayName} — ${profiles.gemini.roleTitle}`,
    cockpitTitle: `DEV-SQUAD COCKPIT · ${options.lineup.toUpperCase()}`,
    tmuxSocketName: options.tmuxSocketName,
  });

  // Record pane IDs (and isolated tmux socket if used) so _cockpit and `dev-squad stop` know exact targets
  const sessionDir = getSessionDir(sessionId);
  const panesFile = path.join(sessionDir, 'panes.json');
  const startupErrorFile = path.join(sessionDir, 'startup-error.txt');
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    panesFile,
    `${JSON.stringify(
      {
        ...panes,
        ...(options.tmuxSocketName
          ? { tmuxSocketName: options.tmuxSocketName }
          : {}),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  // Wait up to 4s for the embedded Broker inside _cockpit to come online
  let webUrl: string | undefined;
  let brokerReady = false;
  for (let i = 0; i < 80; i++) {
    if (fs.existsSync(startupErrorFile)) {
      const reason = fs.readFileSync(startupErrorFile, 'utf8').trim();
      tmux.killSession();
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // ignore
      }
      throw new Error(`Failed starting dev-squad broker: ${reason}`);
    }
    if (resolveActiveSession({ sessionId, socketPath })) {
      try {
        const snap = await brokerRequest<{ webUrl?: string }>(
          socketPath,
          'GET',
          '/snapshot',
          undefined,
          500,
        );
        if (!options.enableWeb || Boolean(snap.webUrl)) {
          webUrl = snap.webUrl;
          brokerReady = true;
          break;
        }
      } catch {
        // retry while socket initializes
      }
    }
    await sleep(50);
  }

  if (!brokerReady) {
    const fileReason = fs.existsSync(startupErrorFile)
      ? fs.readFileSync(startupErrorFile, 'utf8').trim()
      : '';
    const paneTail = tmux
      .capturePane(panes.cockpit)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-3)
      .join(' | ');
    tmux.killSession();
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // ignore
    }
    throw new Error(
      `Failed starting dev-squad broker: ${
        fileReason || paneTail || 'timed out waiting for broker socket'
      }`,
    );
  }

  let webLoginUrl: string | undefined;
  if (webUrl) {
    const loginResp = await brokerRequest<{
      url: string;
      expiresAt: string;
      launcherPath: string;
    }>(socketPath, 'GET', '/web/login-url', undefined, 500).catch(() => null);
    webLoginUrl = loginResp?.url;
  }

  if (options.attach) {
    if (webLoginUrl) {
      console.log(
        `◆ Flight Deck sign-in link (single-use, 5m): ${webLoginUrl}`,
      );
    }
    tmux.attachInteractive();
  }

  return {
    sessionId,
    tmuxSessionName,
    socketPath,
    webUrl,
    webLoginUrl,
    lineup: options.lineup,
  };
}

export async function runEmbeddedCockpitHost(opts: {
  sessionId: string;
  workspaceRoot: string;
  tmuxSessionName: string;
  lineup: SquadLineup;
  maxHops: number;
  conserveClaude: boolean;
  enableWebPort?: number | boolean;
  tmuxSocketName?: string;
}): Promise<void> {
  if (!/^[a-zA-Z0-9_-]+$/.test(opts.sessionId)) {
    throw new Error(`Invalid sessionId "${opts.sessionId}"`);
  }

  const tmux = new TmuxController(opts.tmuxSessionName, opts.tmuxSocketName);
  const sessionDir = getSessionDir(opts.sessionId);

  const readPaneIds = (): { claude: string; gemini: string; cockpit: string } | null => {
    const panesFile = path.join(sessionDir, 'panes.json');
    try {
      return JSON.parse(fs.readFileSync(panesFile, 'utf8')) as {
        claude: string;
        gemini: string;
        cockpit: string;
      };
    } catch {
      return null;
    }
  };

  const dispatchToPane = async (
    target: DispatchTarget,
    text: string,
  ): Promise<WakeResult> => {
    const panes = readPaneIds();
    if (!panes) {
      return { delivered: false, reason: 'tmux pane map not ready yet' };
    }
    const targets: AgentId[] =
      target === 'both' ? ['claude', 'gemini'] : [target];
    const failures: string[] = [];
    for (const agent of targets) {
      const res = await injectPromptIntoPane({
        paneId: panes[agent],
        text,
        tmuxSocketName: opts.tmuxSocketName,
        bracketed: true,
      });
      if (!res.delivered) {
        failures.push(`${agent}: ${res.reason ?? 'pane delivery failed'}`);
      }
    }
    if (failures.length > 0) {
      return { delivered: false, reason: failures.join('; ') };
    }
    return { delivered: true };
  };

  let broker!: Awaited<ReturnType<typeof startBrokerServer>>;
  try {
    broker = await startBrokerServer({
      sessionId: opts.sessionId,
      workspaceRoot: opts.workspaceRoot,
      tmuxSessionName: opts.tmuxSessionName,
      lineup: opts.lineup,
      maxHops: opts.maxHops,
      conserveClaude: opts.conserveClaude,
      enableWebPort: opts.enableWebPort,
      renderWebUi: renderMissionControlHtml,
      onProbeAgent: async (agent) => {
        const panes = readPaneIds();
        if (!panes) return { state: 'unknown' };
        return probePane(panes[agent], opts.tmuxSocketName);
      },
      onWakeAgent: async (wakeReq) => {
        const panes = readPaneIds();
        if (!panes) {
          return { delivered: false, reason: 'tmux pane map not ready yet' };
        }
        return injectPromptIntoPane({
          paneId: panes[wakeReq.target],
          text: wakeReq.prompt,
          tmuxSocketName: opts.tmuxSocketName,
          bracketed: true,
        });
      },
      onUserDispatch: async ({ target, text }) => {
        return dispatchToPane(target, text);
      },
      onPlaybookTrigger: async ({ playbook, arg }) => {
        return executePlaybook(
          {
            socketPath: getBrokerSocketPath(opts.sessionId),
            dispatchToAgent: (target, text) =>
              broker.dispatchPrompt(target, text),
          },
          playbook,
          arg,
        );
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(sessionDir, 'startup-error.txt'), `${msg}\n`, {
        mode: 0o600,
      });
    } catch {
      // ignore secondary write errors
    }
    try {
      fs.unlinkSync(getBrokerSocketPath(opts.sessionId));
    } catch {
      // ignore
    }
    throw err;
  }

  let shuttingDown = false;
  const cleanShutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await broker.close();
    tmux.killSession();
  };

  process.on('SIGTERM', () => {
    void cleanShutdown().then(() => process.exit(0));
  });
  process.on('SIGHUP', () => {
    void cleanShutdown().then(() => process.exit(0));
  });

  await runCockpitApp({
    socketPath: broker.socketPath,
    dispatchPrompt: (target, text) => broker.dispatchPrompt(target, text),
    focusPane: (paneTarget) => {
      const panes = readPaneIds();
      if (!panes) return false;
      return controllerSelectPane(panes[paneTarget], opts.tmuxSocketName);
    },
    onQuit: cleanShutdown,
  });
}

function controllerSelectPane(paneId: string, tmuxSocketName?: string): boolean {
  try {
    const args = [
      ...(tmuxSocketName ? ['-L', tmuxSocketName] : []),
      'select-pane',
      '-t',
      paneId,
    ];
    return spawnSync('tmux', args, {
      stdio: 'ignore',
      env: buildTmuxEnv(tmuxSocketName),
    }).status === 0;
  } catch {
    return false;
  }
}
